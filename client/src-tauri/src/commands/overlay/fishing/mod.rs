//! 半透明钓鱼数据悬浮窗（HUD Overlay）管理模块
//!
//! 职责：
//! 1. 按需创建/销毁无边框透明置顶副窗口 `fishing-overlay`（关闭或未检测到游戏时零 WebView 占用）；
//! 2. Windows 下调用 `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`，排除在
//!    WGC / DXGI / ScreenDC 截图采集之外，尽量避免干扰视觉识别与 ONNX 检测；
//! 3. 设置 `WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`，避免出现在任务栏/Alt+Tab 并减少抢焦；
//! 4. 后台单协调线程跟踪游戏窗口客户区（Per-Monitor DPI 感知），支持六方位预设锚定与自由拖动相对偏移，
//!    Windows 下默认在游戏未启动、客户区未就绪或最小化时自动隐藏（仅在设置页临时开启桌面预览时回退到工作区显示）；
//! 5. 智能鼠标穿透：面板主体始终穿透（不拦截 `SendInput` 模拟点击），仅当物理鼠标悬停在
//!    顶部抬头栏且未被锁定时临时允许点击展开/收起或拖动（按住 Alt 亦可临时解锁）；
//! 6. 无跨线程窗口操作锁：所有窗口建/毁/显/隐/定位/配置广播由单一协调线程串行执行，
//!    `OVERLAY_STATE` 仅在纯内存读写期间短暂加锁；通过独立的配置修订号、尺寸修订号以及
//!    「原生操作 → 提交快照与单调序号 → 广播事件 → 确认已广播」四段式提交，保证退出零死锁、
//!    同代次更新不丢失、冷启动先订阅后拉快照永不漏终态。

mod model;
pub(in crate::commands) mod window;

use serde::{Deserialize, Serialize};
const DEFAULT_POSITION: &str = "top-right";
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FishingOverlayOptions {
    pub enabled: bool,
    pub visible: bool,
    #[serde(default = "super::default_anti_capture")]
    pub anti_capture: bool,
    #[serde(default = "default_position")]
    pub position: String,
    #[serde(default = "default_placement_mode")]
    pub placement_mode: String,
    #[serde(default)]
    pub custom_x: Option<f64>,
    #[serde(default)]
    pub custom_y: Option<f64>,
    #[serde(default)]
    pub desktop_custom_x: Option<f64>,
    #[serde(default)]
    pub desktop_custom_y: Option<f64>,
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
    pub preview: bool,
    #[serde(default)]
    pub preview_reset_nonce: Option<u64>,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default = "default_ui_mode")]
    pub ui_mode: String,
    #[serde(default = "default_island_theme")]
    pub island_theme: String,
    #[serde(default = "default_island_collapse_mode")]
    pub island_collapse_mode: String,
    #[serde(default = "default_island_auto_collapse_sec")]
    pub island_auto_collapse_sec: u32,
    #[serde(default)]
    pub island_auto_expand_on_fishing: bool,
    #[serde(default = "default_true")]
    pub island_rare_catch_toast: bool,
    #[serde(default)]
    pub app_theme: Option<String>,
    #[serde(default)]
    pub sync_session: Option<u64>,
    #[serde(default)]
    pub sync_seq: Option<u64>,
    #[serde(default)]
    pub config_seq: u64,
}

fn default_position() -> String {
    DEFAULT_POSITION.to_string()
}

fn default_placement_mode() -> String {
    "game".to_string()
}

impl FishingOverlayOptions {
    pub(super) fn is_desktop_mode(&self) -> bool {
        self.placement_mode == "desktop"
    }
}

fn default_opacity() -> f64 {
    0.84
}

fn default_header_height() -> f64 {
    38.0
}

fn default_ui_mode() -> String {
    "dynamic-island".to_string()
}

fn default_island_theme() -> String {
    "dark".to_string()
}

fn default_island_collapse_mode() -> String {
    "never".to_string()
}

fn default_island_auto_collapse_sec() -> u32 {
    15
}

fn default_true() -> bool {
    true
}

impl Default for FishingOverlayOptions {
    fn default() -> Self {
        Self {
            enabled: false,
            visible: false,
            anti_capture: super::default_anti_capture(),
            position: default_position(),
            placement_mode: default_placement_mode(),
            custom_x: None,
            custom_y: None,
            desktop_custom_x: None,
            desktop_custom_y: None,
            collapsed: false,
            click_through_locked: false,
            opacity: default_opacity(),
            header_height: default_header_height(),
            fishing_active: false,
            preview: false,
            preview_reset_nonce: None,
            language: None,
            ui_mode: default_ui_mode(),
            island_theme: default_island_theme(),
            island_collapse_mode: default_island_collapse_mode(),
            island_auto_collapse_sec: default_island_auto_collapse_sec(),
            island_auto_expand_on_fishing: false,
            island_rare_catch_toast: true,
            app_theme: None,
            sync_session: None,
            sync_seq: None,
            config_seq: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FishingOverlayDragResult {
    pub placement_mode: String,
    pub position: String,
    pub custom_x: f64,
    pub custom_y: f64,
}
