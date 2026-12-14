//! MaaPetit 核心业务命令与运行时服务模块（无 Tauri 依赖）

pub mod types;
pub mod utils;

pub mod account_state;
pub mod aggregator;
pub mod app_config;
pub mod config_secrets;
pub mod credential;
pub(crate) mod credential_store;
mod diagnostic_images;
mod diagnostic_upload;
pub mod download;
pub mod file_ops;
pub mod fishing_stats;
pub mod harvest_stats;
pub mod library_diagnostics;
pub mod maa_agent;
pub mod maa_core;
pub mod maa_library;
pub mod mirrorchyan;
pub mod notification;
pub mod project_patch;
#[cfg(windows)]
mod task_power;
pub mod redeem_codes;
pub mod shop_ocr;
pub mod state;
pub mod storage_cleanup;
pub mod system;
mod task_diagnostics;
pub mod telemetry;
pub mod update;
mod update_mirrors;
pub mod user_routes;
mod window_diagnostics;
pub mod window_hold;

// 重新导出类型与常用入口
pub use app_config::AppConfigState;
pub use file_ops::get_data_dir;
pub use types::MaaState;
pub use update::cleanup_dir_contents;
