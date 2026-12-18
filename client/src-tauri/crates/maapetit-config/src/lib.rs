//! Shared project configuration, backup recovery and credential migration.
mod app_config;
mod error;
mod keychain;
mod redact;
pub use error::CommitError;
mod notification_revisions;
pub use notification_revisions::{
    channels as notification_channels, preference as notification_preference,
};
mod config_secrets;
mod credential;

pub use app_config::{AppConfigState, CommitReceipt, ConfigRecoveryNotice, Project, Snapshot};
pub use credential::{
    credential_status, delete_credential, get_credential_if_configured, migrate_legacy_at_startup,
    set_credential, CredentialKind, CredentialReceipt, CredentialStatus, MigrationReport,
};

mod web;
pub use config_secrets::{
    action_arguments, has_sealed_prefix, input_secret, notification, reject_sealed_payload,
};
pub use web::ConfigChange;

pub use app_config::read_interface_project_name;
pub use credential::clear_os_credentials;

impl AppConfigState {
    /// A desktop form can omit a locked field. Check the saved task before running it.
    pub fn check_task_secrets(
        &self,
        instance: &str,
        selected: &[Option<&str>],
    ) -> Result<(), String> {
        use config_secrets::{ConfigContainer::Instances, LockedSecretScope::*};
        let status = config_secrets::inspect_locked(
            self.loaded_project_name().unwrap_or_default(),
            &self.snapshot().value,
        );
        for entry in status.locked_secrets {
            let blocked = match entry.scope {
                GlobalPasswordOption { .. } => true,
                SpecialTask {
                    container: Instances,
                    instance_id,
                    task_id,
                    ..
                }
                | PasswordOption {
                    container: Instances,
                    instance_id,
                    task_id,
                    ..
                } => {
                    instance_id == instance
                        && selected.iter().any(|id| id.is_none_or(|id| id == task_id))
                }
                _ => false,
            };
            if blocked {
                return Err("当前任务包含锁定的配置，请先解锁或重置".into());
            }
        }
        Ok(())
    }
}
