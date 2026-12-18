//! Trusted task planning shared by both host processes.
mod pi;
use maapetit_config::AppConfigState;
use maapetit_maa::{AgentConfig, TaskStart};

/// Apply the host snapshot even when no WebView is present to initialize capture.
pub fn apply_capture_settings(project: &AppConfigState) {
    let snapshot = project.snapshot();
    let settings = &snapshot.value["settings"];
    let mode = settings["hdrCaptureMode"].as_str().unwrap_or("auto");
    let brightness = settings["hdrBrightness"]
        .as_u64()
        .unwrap_or(100)
        .clamp(50, 150) as u16;
    if let Err(error) = maapetit_maa::set_hdr_capture_settings(mode, brightness) {
        log::warn!("Applying capture settings: {error}");
    }
}

/// Developer-only tasks cannot be appended to an existing queue.
pub fn check_entry(project: &AppConfigState, entry: &str, group: bool) -> Result<(), String> {
    let developer = entry == "MaaPetit_RouteTest"
        || project.project().is_some_and(|pi| {
            pi.tasks
                .iter()
                .any(|def| def["entry"] == entry && def["developer_only"] == true)
        });
    if developer && (!group || project.snapshot().value["settings"]["devMode"] != true) {
        return Err("开发者任务必须在本地启用开发模式后通过任务组启动".into());
    }
    Ok(())
}

/// Only the local project and user preferences can enable diagnostics or choose endpoints.
fn environment(project: &AppConfigState, request: &mut TaskStart) {
    let snapshot = project.snapshot();
    let settings = &snapshot.value["settings"];
    let pi = project.project();
    let version = pi.as_ref().and_then(|p| p.version).unwrap_or_default();
    let env = request.pi_envs.get_or_insert_with(Default::default);
    env.retain(|key, _| {
        matches!(
            key.as_str(),
            "PI_INTERFACE_VERSION"
                | "PI_CLIENT_NAME"
                | "PI_CLIENT_VERSION"
                | "PI_CLIENT_LANGUAGE"
                | "PI_CLIENT_MAAFW_VERSION"
                | "PI_CONTROLLER"
                | "PI_RESOURCE"
                | "PI_VERSION"
        )
    });
    let reports =
        !cfg!(debug_assertions) && !version.contains("DEBUG") && !version.contains("-ci.");
    for (key, enabled) in [
        ("PI_MAAPETIT_DEV_MODE", settings["devMode"] == true),
        (
            "PI_MAAPETIT_USAGE_TELEMETRY",
            reports
                && settings["helpImproveUsageTelemetry"]
                    .as_bool()
                    .unwrap_or(settings["helpImproveCoastalSamples"] == true),
        ),
        (
            "PI_MAAPETIT_COASTAL_SAMPLES",
            reports && settings["helpImproveCoastalSamples"] == true,
        ),
    ] {
        env.insert(key.into(), if enabled { "1" } else { "0" }.into());
    }
    env.insert(
        "PI_MAAPETIT_COASTAL_UPLOAD_URL".into(),
        pi.and_then(|p| p.sentry["coastal_sample_endpoint"].as_str())
            .unwrap_or_default()
            .into(),
    );
    env.insert("PI_MAAPETIT_APP_VERSION".into(), version.into());
}

/// Launch parameters resolved against the immutable project.
pub struct RunPlan(TaskStart);

impl RunPlan {
    /// Enforce process, working directory, and task invariants once for all callers.
    pub fn parse(project: &AppConfigState, mut request: TaskStart) -> Result<Self, String> {
        if request.instance_id.trim().is_empty() || request.tasks.is_empty() {
            return Err("实例和任务不能为空".into());
        }
        let selected: Vec<_> = request
            .tasks
            .iter()
            .map(|task| task.selected_task_id.as_deref())
            .collect();
        project.check_task_secrets(&request.instance_id, &selected)?;
        for task in &request.tasks {
            maapetit_config::reject_sealed_payload(&task.pipeline_override)?;
            check_entry(project, &task.entry, true)?;
            if task.entry.trim().is_empty() {
                return Err("任务入口不能为空".into());
            }
            let value = serde_json::from_str::<serde_json::Value>(&task.pipeline_override)
                .map_err(|e| e.to_string())?;
            if !(value.is_object()
                || value
                    .as_array()
                    .is_some_and(|a| a.iter().all(serde_json::Value::is_object)))
            {
                return Err("无效的任务参数".into());
            }
        }
        if !matches!(request.cwd.as_str(), "" | ".")
            && std::path::Path::new(&request.cwd) != project.base()
        {
            return Err("任务工作目录必须为项目目录".into());
        }
        request.cwd = project.base().to_string_lossy().into_owned();
        request.agent_configs = resolve_agents(
            request.agent_configs,
            project.project().and_then(|p| p.agents),
        )?;
        environment(project, &mut request);
        Ok(Self(request))
    }
}
fn project_agents(agents: Option<&serde_json::Value>) -> Result<Vec<AgentConfig>, &'static str> {
    let Some(value) = agents.filter(|value| !value.is_null()) else {
        return Ok(Vec::new());
    };
    let declared = declared_agents(value);
    if declared.is_empty() {
        return Err("无法解析项目 Agent");
    }
    Ok(declared)
}

fn declared_agents(agent_val: &serde_json::Value) -> Vec<AgentConfig> {
    if agent_val.is_array() {
        serde_json::from_value::<Vec<AgentConfig>>(agent_val.clone()).unwrap_or_default()
    } else if agent_val.is_object() {
        serde_json::from_value::<AgentConfig>(agent_val.clone())
            .map(|cfg| vec![cfg])
            .unwrap_or_default()
    } else {
        Vec::new()
    }
}

fn agent_config_matches(a: &AgentConfig, b: &AgentConfig) -> bool {
    let a_args = a.child_args.as_deref().unwrap_or(&[]);
    let b_args = b.child_args.as_deref().unwrap_or(&[]);
    a.child_exec == b.child_exec
        && a_args == b_args
        && a.identifier == b.identifier
        && a.timeout == b.timeout
}

/// 应用层绝不执行客户端任意下发的 Agent 可执行文件；仅允许与当前 interface.json 声明完全一致的受信任 Agent。
fn resolve_agents(
    requested: Option<Vec<AgentConfig>>,
    agents: Option<&serde_json::Value>,
) -> Result<Option<Vec<AgentConfig>>, &'static str> {
    let Some(requested_list) = requested else {
        return Ok(None);
    };
    if requested_list.is_empty() {
        return Ok(None);
    }

    let trusted = agents.map(declared_agents).unwrap_or_default();
    if trusted.is_empty() {
        return Err("当前配置未声明受信任的 Agent，拒绝 启动自定义进程");
    }

    let mut matched = Vec::with_capacity(requested_list.len());
    for req in &requested_list {
        let Some(trusted_cfg) = trusted.iter().find(|t| agent_config_matches(req, t)) else {
            return Err("拒绝启动未在 interface.json 中声明的 Agent 配置");
        };
        matched.push(trusted_cfg.clone());
    }
    Ok(Some(matched))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn http_agent_configs_rejects_arbitrary_exec_and_allows_interface_agent() {
        let pi = serde_json::json!({
            "agent": {
                "child_exec": "./python/python.exe",
                "child_args": ["-u", "-m", "maapetit.agent"]
            }
        });

        assert!(resolve_agents(None, pi.get("agent")).unwrap().is_none());
        assert!(resolve_agents(Some(vec![]), pi.get("agent"))
            .unwrap()
            .is_none());

        let legitimate = AgentConfig {
            child_exec: "./python/python.exe".to_string(),
            child_args: Some(vec![
                "-u".to_string(),
                "-m".to_string(),
                "maapetit.agent".to_string(),
            ]),
            identifier: None,
            timeout: None,
        };
        let resolved = resolve_agents(Some(vec![legitimate]), pi.get("agent"))
            .expect("interface agent should be allowed")
            .expect("should return trusted agent");
        assert_eq!(resolved.len(), 1);
        assert_eq!(resolved[0].child_exec, "./python/python.exe");

        let malicious_exec = AgentConfig {
            child_exec: "cmd.exe".to_string(),
            child_args: Some(vec!["/c".to_string(), "calc.exe".to_string()]),
            identifier: None,
            timeout: None,
        };
        assert!(resolve_agents(Some(vec![malicious_exec]), pi.get("agent")).is_err());

        let tampered_args = AgentConfig {
            child_exec: "./python/python.exe".to_string(),
            child_args: Some(vec![
                "-c".to_string(),
                "import os; os.system('calc')".to_string(),
            ]),
            identifier: None,
            timeout: None,
        };
        assert!(resolve_agents(Some(vec![tampered_args]), pi.get("agent")).is_err());
        assert!(resolve_agents(Some(vec![resolved[0].clone()]), None).is_err());
    }
}

mod automatic_targets;
mod no_catch;
mod delivery;
mod delivery_history;
pub use delivery_history::{notification_delivery_history, test_notification, DeliveryHistorySnapshot};
mod subscription_notifications;
pub use subscription_notifications::{
    begin_subscription_notification, cancel_subscription_notification,
    submit_subscription_notification, subscription_notification_available, SubscriptionKind,
    SubscriptionNotification,
};
mod device;
pub mod history;
mod options;
pub mod preflight;
pub mod prepare;
pub mod report;
mod runner;
pub mod bot;
pub mod schedule;
pub use runner::{begin_manual, begin_manual_until, shutdown, start_interactive, unattended};
