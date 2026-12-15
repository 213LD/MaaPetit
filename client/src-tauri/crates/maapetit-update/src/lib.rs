//! Release discovery, download integrity and installation.
mod download;
mod installer;
mod mirrorchyan;
mod project_patch;
mod types;
mod update;
mod update_mirrors;

pub use download::{
    cancel_download, download_file, get_github_release_by_version, get_github_releases,
    GitHubFetchError,
};
pub use mirrorchyan::check_mirrorchyan_update;
pub use project_patch::apply_project_patch;
pub use types::{ChangesJson, DownloadProgressEvent, DownloadResult, GitHubAsset, GitHubRelease};
pub use update::{
    apply_full_update, apply_incremental_update, check_changes_json, cleanup_dir_contents,
    cleanup_extract_dir, cleanup_update_artifacts, extract_zip, fallback_update, move_file_to_old,
};

/// Host-controlled portable update workflow.
pub mod portable;
