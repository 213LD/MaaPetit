//! MaaFramework runtime, agents, callbacks and task lifecycle.

mod submitted;
pub use submitted::{BuiltinTask, SubmittedJobs};
mod agent;
mod no_catch;
pub use no_catch::{FishingScene, NoCatch};
mod commands;
mod events;
mod stop;
pub use stop::{StopReason, StopSignal};
mod mxu_actions;
mod screenshot_service;
mod stream;
pub use screenshot_service::{screenshot_subscribe, screenshot_unsubscribe};

pub use commands::discovery::{AdbDevice, GamescopeInstance, Win32Window};
pub use commands::library_diagnostics::FailureNotice;
pub use commands::library_path::maa_library_filename;
#[cfg(windows)]
pub use commands::maa_agent::child_process_job;
pub use commands::maa_agent::{resolve_agent_exec_path, stop_agent, terminate_agent_processes};
pub use commands::maa_core::{
    check_version, connect_controller, create_instance, destroy_instance, destroy_resource,
    get_cached_image, get_connection_status, get_resource_hash, get_task_status, get_version, init,
    is_resource_loaded, is_running, load_resource, matches_resource, override_pipeline, post_click, post_screencap,
    release_controller, request_stop, run_task, set_hdr_capture_settings, set_resource_dir,
    stop_task, ReleaseControllerOutcome, StopOutcome,
};
pub use commands::maa_library::{check_vcredist_missing, configure_logging};
pub use commands::run::{
    end_update_install, is_update_installing, reset_cast_aim_calibration,
    reset_flick_calibration, try_begin_update_install, verify_update_restart, AdmissionError,
    Reservation, TaskGroup,
};
pub use commands::state::{acquire_window_hold, release_window_hold};
pub use commands::state::{
    clear_instance_logs, get_all_logs, get_all_states, get_instance_state, log_to_stdout, push_log,
};
pub use commands::state::{
    diagnose_win32_windows, find_adb_devices, find_gamescope_instances, find_win32_windows,
    find_wlroots_sockets,
};
pub use commands::toolkit::{
    get_macos_permissions, request_macos_permissions, request_macos_permissions_sync,
    MacOSPermissionSettings, MacOSPermissions,
};
pub use commands::types::{
    ActiveRun, AgentConfig, AllInstanceStates, ConnectionStatus, ControllerConfig, InstanceState,
    LogEntryDto, MaaState, Prepared, RunPhase, RunTrigger, TaskConfig, TaskStart, TaskStatus,
    VersionCheckResult,
};
pub use commands::utils::{emit_callback_event, emit_config_changed, emit_state_changed};
pub use events::{
    AgentEventPayload, AgentOutputEvent, RadiantCatchData, CoreEvent, EventBus, EventSink, MaaCallbackEvent, StateChangedEvent,
};

pub use commands::{maa_core::capture_frame_size, shop_ocr};

#[cfg(test)]
pub(crate) use commands::maa_core::stop_from_action;
