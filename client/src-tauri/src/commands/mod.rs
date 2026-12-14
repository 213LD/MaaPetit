//! Tauri 桌面壳命令模块
//!
//! 桌面专属模块（托盘、悬浮窗、系统重启）保留在 `mxu` 壳中；
//! 所有核心业务命令均通过 `core_bridge` / `system` 薄封装委托给 `maapetit_core`。

pub mod core_bridge;
pub mod debug_overlay;
pub mod fishing_overlay;
pub mod minimap;
pub mod minimap_logic;
pub mod overlay_common;
pub mod system;
pub mod tray;
pub mod window_pin;

// 为 `main.rs` 与 `webview2` 模块保留工具路径重导出
pub use maapetit_core::commands::utils;
