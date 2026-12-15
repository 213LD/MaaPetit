//! Instance ownership, task execution and capture are registered together.
//! Authentication is applied once by the parent router.
use super::*;

mod captures;
mod instances;
mod tasks;

protected_routes! {
    pub(super) fn routes;
    get "/maa/state" => instances::get_maa_state,
    get "/maa/initialized" => instances::get_maa_initialized,
    get "/maa/devices" => instances::get_adb_devices,
    get "/maa/windows" => instances::get_win32_windows,
    get "/maa/macos-permissions" => instances::get_macos_permissions,
    post "/maa/macos-permissions" => instances::request_macos_permissions,
    get "/maa/wlroots-sockets" => instances::get_wlroots_sockets,
    get "/maa/gamescope-instances" => instances::get_gamescope_instances,
    put "/maa/instances/:id" => instances::create_instance,
    delete "/maa/instances/:id" => instances::destroy_instance,
    post "/maa/instances/:id/connect" => instances::connect_controller,
    post "/maa/instances/:id/disconnect" => instances::release_controller,
    post "/maa/instances/:id/window-hold" => instances::acquire_window_hold,
    delete "/maa/instances/:id/window-hold/:hold_id" => instances::release_window_hold,
    delete "/maa/instances/:id/resource" => instances::release_resource,
    post "/maa/instances/:id/resource/load" => instances::load_resource,
    post "/maa/instances/:id/tasks/run" => tasks::run_task,
    post "/maa/instances/:id/prepare" => tasks::prepare,
    post "/maa/instances/:id/tasks/start" => tasks::start_tasks,
    post "/maa/instances/:id/tasks/stop" => tasks::stop_task,
    post "/maa/instances/:id/tasks/:task_id/pipeline" => tasks::override_pipeline,
    post "/maa/instances/:id/tasks/renew" => tasks::renew,
    post "/maa/instances/:id/tasks/begin" => tasks::begin_manual,
    post "/maa/instances/:id/click" => tasks::post_click,
    post "/maa/instances/:id/screenshot" => captures::get_screenshot,
    post "/maa/instances/:id/screenshot/subscribe" => captures::screenshot_subscribe,
    post "/maa/instances/:id/screenshot/unsubscribe" => captures::screenshot_unsubscribe,
}
