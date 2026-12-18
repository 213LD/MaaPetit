//! 托盘相关命令

use crate::tray;

/// 设置关闭时是否最小化到托盘
#[tauri::command]
pub fn set_minimize_to_tray(enabled: bool) {
    tray::set_minimize_to_tray(enabled);
    log::info!("Minimize to tray: {}", enabled);
}

/// 更新托盘图标
#[tauri::command]
pub fn update_tray_icon(icon_path: String) -> Result<(), String> {
    tray::update_tray_icon(&icon_path)
}

/// 更新托盘 tooltip
#[tauri::command]
pub fn update_tray_tooltip(tooltip: String) -> Result<(), String> {
    tray::update_tray_tooltip(&tooltip)
}

/// 更新托盘菜单文案
#[tauri::command]
pub fn update_tray_menu(
    app: tauri::AppHandle,
    show: String,
    start: String,
    stop: String,
    restore: String,
    quit: String,
) -> Result<(), String> {
    tray::update_tray_menu(&app, &show, &start, &stop, &restore, &quit)
}
