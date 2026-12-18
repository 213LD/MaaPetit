//! Launch only an action already registered locally or declared by the project.
use super::options::{items, Options};
use maapetit_config::{AppConfigState, Snapshot};
use maapetit_maa::{self as maa, EventBus, MaaState};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

/// Action configuration is read exclusively from the original host snapshot.
pub async fn action(
    project: &AppConfigState,
    maa: &MaaState,
    id: &str,
    run: &str,
    key: &str,
) -> Result<i32, String> {
    let snapshot = project.snapshot();
    let saved = items(&snapshot.value["instances"])
        .iter()
        .find(|v| v["id"] == id)
        .ok_or("未知实例")?;
    let action = items(&saved["preActions"])
        .iter()
        .find(|v| v["id"] == key && v["enabled"] == true)
        .ok_or("前置程序未登记或未启用")?;
    run_action(project, maa, id, run, action).await
}

async fn run_action(
    project: &AppConfigState,
    maa: &MaaState,
    id: &str,
    run: &str,
    action: &Value,
) -> Result<i32, String> {
    let program = action["program"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("缺少前置程序")?;
    if action["skipIfRunning"] == true && maapetit_platform::check_process_running(program) {
        return Ok(0);
    }
    maapetit_core::run_action(
        maa.preparation_signal(id, run)?,
        id.into(),
        program.into(),
        maapetit_config::action_arguments(
            project.loaded_project_name().unwrap_or_default(),
            action["args"].as_str().unwrap_or_default(),
        )?,
        Some(project.base().to_string_lossy().into_owned()),
        action["waitForExit"].as_bool().unwrap_or(true),
        action["useCmd"].as_bool(),
    )
    .await
}

/// Build official launcher arguments without accepting program paths or command lines from HTTP.
pub async fn start_game(
    project: &AppConfigState,
    maa: &MaaState,
    id: &str,
    run: &str,
    timeout: u16,
) -> Result<i32, String> {
    let snapshot = project.snapshot();
    let instance = items(&snapshot.value["instances"])
        .iter()
        .find(|v| v["id"] == id)
        .ok_or("未知实例")?;
    launch_game(project, maa, id, run, timeout, instance).await
}

async fn launch_game(
    project: &AppConfigState,
    maa: &MaaState,
    id: &str,
    run: &str,
    timeout: u16,
    instance: &Value,
) -> Result<i32, String> {
    if !(30..=900).contains(&timeout) {
        return Err("启动等待时间超出范围".into());
    }
    let pi = project.project().ok_or("项目未加载")?;
    let launch = pi
        .pre_tasks
        .iter()
        .find(|def| def["name"] == "start_game")
        .ok_or("项目未声明启动任务")?;
    let path = items(&instance["tasks"])
        .iter()
        .find(|task| task["taskName"] == "__MXU_PRETASK__start_game")
        .and_then(|t| t["optionValues"]["StartGameProgram"]["values"]["path"].as_str())
        .unwrap_or_default();
    let mut args = items(&launch["args"])
        .iter()
        .map(|v| v.as_str().map(str::to_owned).ok_or("无效启动参数"))
        .collect::<Result<Vec<_>, _>>()?;
    args.push(json!({"StartGameProgram":{"path":path},"StartGameTimeout":{"seconds":timeout.to_string()}}).to_string());
    maapetit_core::run_pretask(
        maa.preparation_signal(id, run)?,
        id.into(),
        launch["exec"].as_str().ok_or("无效启动程序")?.into(),
        args,
        Some(project.base().to_string_lossy().into_owned()),
        launch["cancel_on_stop"].as_bool(),
    )
    .await
}

/// Resolve a declared controller or resource without accepting client-supplied paths.
fn named<'a>(candidates: &'a [Value], name: &Value) -> Result<&'a Value, String> {
    let selected = match name.as_str().filter(|s| !s.is_empty()) {
        Some(key) => candidates.iter().find(|v| v["name"] == key),
        None => candidates.first(),
    };
    selected.ok_or_else(|| format!("未找到项目定义 {name}"))
}

/// All effects of one preparation use the same immutable selection and action arguments.
pub(super) struct Saved<'a> {
    store: &'a AppConfigState,
    snapshot: &'a Snapshot,
    id: &'a str,
    instance: &'a Value,
    options: Options<'a>,
}

impl<'a> Saved<'a> {
    pub(super) fn resolve(
        store: &'a AppConfigState,
        snapshot: &'a Snapshot,
        id: &'a str,
    ) -> Result<Self, String> {
        let project = store.project().ok_or("项目尚未加载")?;
        let config = &snapshot.value;
        let instance = items(&config["instances"])
            .iter()
            .find(|v| v["id"] == id)
            .ok_or("实例已移除")?;
        if instance["preAction"]["enabled"] == true && !instance["preActions"].is_array() {
            return Err("前置操作需要桌面确认".into());
        }
        let controller = named(project.controllers, &instance["controllerName"])?;
        let resource = named(project.resources, &instance["resourceName"])?;
        Ok(Self {
            store,
            snapshot,
            id,
            instance,
            options: Options {
                project,
                controller,
                resource,
                global: &config["globalOptionValues"],
            },
        })
    }

    fn agents(&self) -> Result<Vec<maa::AgentConfig>, String> {
        Ok(super::project_agents(self.options.project.agents)?)
    }

    fn queue(&self, selected: Option<&[String]>) -> Result<super::options::Queue, String> {
        self.options.compile(self.instance, selected)
    }

    fn environment(
        &self,
        maa: &MaaState,
    ) -> Result<std::collections::HashMap<String, String>, String> {
        let locale = super::pi::language(self.snapshot.value["settings"]["language"].as_str());
        super::pi::environment(
            maa,
            locale,
            self.store.translation_for(locale),
            self.options.controller,
            self.options.resource,
            self.options.project.version,
        )
    }

    pub(super) fn scheduled_start(
        &self,
        maa: &MaaState,
    ) -> Result<(maa::TaskStart, Option<u16>), String> {
        let project = self.options.project;
        let config = &self.snapshot.value;
        let reminders = super::preflight::reminders(
            project.options,
            &config["globalOptionValues"]["GameKeysMove"],
            items(&self.instance["tasks"]),
        );
        if !reminders.is_empty() {
            return Err(format!("运行前检查需要确认: {reminders:?}"));
        }
        let queue = self.queue(None)?;
        let request = maa::TaskStart {
            instance_id: self.id.to_owned(),
            tasks: queue.tasks,
            agent_configs: Some(self.agents()?),
            cwd: String::new(),
            tcp_compat_mode: config["settings"]["tcpCompatMode"] == true,
            pi_envs: Some(self.environment(maa)?),
            reset_state: true,
            controller_info: None,
        };
        Ok((request, queue.launch))
    }

    pub(super) fn check_current(&self) -> Result<(), String> {
        let latest = self.store.snapshot();
        if latest.revision != self.snapshot.revision
            && (items(&latest.value["instances"])
                .iter()
                .find(|v| v["id"] == self.id)
                != Some(self.instance)
                || latest.value["globalOptionValues"] != *self.options.global
                || latest.value["settings"]["tcpCompatMode"]
                    != self.snapshot.value["settings"]["tcpCompatMode"])
        {
            return Err("加载期间配置已变化".into());
        }
        super::device::check(self.options.controller)
    }

    /// Resource identity includes the controller overlays, in submission order.
    pub(super) fn resource_paths(&self) -> Result<Vec<String>, String> {
        let resource = self.options.resource;
        let controller = self.options.controller;
        let paths = items(&resource["path"])
            .iter()
            .chain(items(&controller["attach_resource_path"]))
            .map(|path| {
                path.as_str()
                    .map(|v| self.store.base().join(v).to_string_lossy().into_owned())
                    .ok_or("无效的项目资源路径")
            })
            .collect::<Result<Vec<_>, _>>()?;
        if paths.is_empty() {
            return Err("项目缺少资源路径".into());
        }
        Ok(paths)
    }

    pub(super) async fn connect(
        &self,
        maa: &Arc<MaaState>,
        events: &Arc<EventBus>,
        run: &str,
        launch: Option<u16>,
    ) -> Result<(), String> {
        let id = self.id;
        let stop = maa.preparation_signal(id, run)?;
        let check = || {
            if stop.requested() || maa.runs.is_closed() {
                return Err("MXU_PRE_ACTION_CANCELLED".into());
            }
            self.check_current()
        };
        check()?;
        if let Some(seconds) = launch {
            if launch_game(self.store, maa, id, run, seconds, self.instance).await? != 0 {
                return Err("游戏启动失败".into());
            }
        }
        let mut reconnect = launch.is_some();
        for action in items(&self.instance["preActions"])
            .iter()
            .filter(|a| a["enabled"] == true)
        {
            check()?;
            reconnect = true;
            if run_action(self.store, maa, id, run, action).await? != 0 {
                return Err("前置操作失败".into());
            }
        }
        check()?;
        // Rediscover the selected target. The controller pool reuses exact native configurations.
        let config = super::device::ready(
            maa,
            self.options.controller,
            &self.instance["savedDevice"],
            reconnect.then_some(&self.snapshot.value["settings"]),
            &stop,
        )
        .await?;
        check()?;
        let bus = Arc::clone(events);
        maa::connect_controller(
            Arc::clone(maa),
            id.to_owned(),
            Some(run),
            config,
            Arc::new(move |message, details| maa::emit_callback_event(&bus, message, details)),
        )
        .await?;
        tokio::time::timeout(Duration::from_secs(60), async {
            while !maa::get_instance_state(maa, id)?.connected {
                if stop.requested() || maa.runs.is_closed() {
                    return Err("MXU_PRE_ACTION_CANCELLED".to_string());
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            Ok(())
        })
        .await
        .map_err(|_| "控制器连接超时")??;
        check()
    }
}

/// A browser or desktop selects tasks by ID. Paths and arguments stay on the host.
pub async fn saved(
    store: &AppConfigState,
    maa: &Arc<MaaState>,
    events: &Arc<EventBus>,
    id: &str,
    run: &str,
    revision: u64,
    selected: &[String],
) -> Result<(), String> {
    let snapshot = store.snapshot();
    if snapshot.revision != revision || selected.is_empty() {
        return Err("所选任务或配置已变化".into());
    }
    let saved = Saved::resolve(store, &snapshot, id)?;
    let queue = saved.queue(Some(selected))?;
    let ids: Vec<_> = selected.iter().map(|id| Some(id.as_str())).collect();
    store.check_task_secrets(id, &ids)?;
    for task in &queue.tasks {
        super::check_entry(store, &task.entry, true)?;
    }
    saved.connect(maa, events, run, queue.launch).await?;
    if !maa::matches_resource(maa, id, &saved.resource_paths()?)? {
        maa::destroy_resource(maa, id, Some(run))?;
    }
    Ok(())
}

impl super::RunPlan {
    /// Keep client telemetry summaries but resolve saved parameters from the
    /// committed revision, including any display profile detected after connection.
    pub fn interactive(
        maa: &MaaState,
        store: &AppConfigState,
        mut request: maa::TaskStart,
        revision: Option<u64>,
    ) -> Result<Self, String> {
        if let Some(expected) = revision {
            let snapshot = store.snapshot();
            if expected != snapshot.revision {
                return Err("提交前配置已变化".into());
            }
            let saved = Saved::resolve(store, &snapshot, &request.instance_id)?;
            request.pi_envs = Some(saved.environment(maa)?);
            // Saved runs use the same project defaults as schedules. Explicit requests
            // still go through the allowlist in RunPlan::parse.
            if request.agent_configs.is_none() {
                request.agent_configs = Some(saved.agents()?);
            }
            let ids = request
                .tasks
                .iter()
                .map(|task| task.selected_task_id.clone().ok_or("缺少任务标识"))
                .collect::<Result<Vec<_>, _>>()?;
            let queue = saved.queue(Some(&ids))?;
            for (target, mut compiled) in request.tasks.iter_mut().zip(queue.tasks) {
                if target.selected_task_id != compiled.selected_task_id
                    || target.entry != compiled.entry
                {
                    return Err("所选任务顺序或入口已变化".into());
                }
                compiled.options = target.options.take();
                *target = compiled;
            }
            saved.check_current()?;
        }
        Self::parse(store, request)
    }
}
