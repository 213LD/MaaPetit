//! Exclusive admission, one-shot preparation and native result collection.
use super::maa_agent::Jobs;
use super::types::{InstanceRuntime, MaaState, Prepared, TaskStatus};
use std::sync::Arc;

#[derive(Debug)]
pub enum AdmissionError {
    Busy,
    Updating,
    Closing,
    Unavailable,
}

impl std::fmt::Display for AdmissionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Busy => "已有任务正在启动或运行，请先停止当前任务组",
            Self::Updating => "正在安装更新并准备重启，请稍候片刻再启动任务。",
            Self::Closing => "宿主正在退出",
            Self::Unavailable => "运行状态不可用",
        })
    }
}

fn has_running_tasks(state: &MaaState) -> Result<bool, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    Ok(instances.values().any(InstanceRuntime::busy))
}

/// Keep admission closed while removing calibration, including during task preparation.
pub fn reset_flick_calibration(state: &MaaState, mode: &str, confirmed: bool) -> Result<usize, String> {
    if !confirmed || !matches!(mode, "pond" | "coastal" | "adaptive_pond" | "adaptive_coastal") {
        return Err("Invalid calibration reset request".into());
    }
    let root = maapetit_storage::get_app_data_dir()?;
    let installing = state.installing.lock().map_err(|e| e.to_string())?;
    if *installing || has_running_tasks(state)? {
        return Err("Stop all tasks before resetting calibration".into());
    }
    clear_flick_files(&root, mode).map_err(|e| e.to_string())
}

/// Remove the independent cast-aim calibration for one mode at every resolution.
/// This stays separate from the legacy flick cache and from the other mode.
pub fn reset_cast_aim_calibration(state: &MaaState, mode: &str, confirmed: bool) -> Result<usize, String> {
    if !confirmed || !matches!(mode, "pond" | "coastal") {
        return Err("Invalid cast-aim calibration reset request".into());
    }
    let root = maapetit_storage::get_app_data_dir()?;
    let installing = state.installing.lock().map_err(|e| e.to_string())?;
    if *installing || has_running_tasks(state)? {
        return Err("Stop all tasks before resetting calibration".into());
    }
    clear_cast_aim_files(&root, mode).map_err(|e| e.to_string())
}

fn clear_cast_aim_files(root: &std::path::Path, mode: &str) -> std::io::Result<usize> {
    use std::{fs, io};
    let mut dir = root.to_path_buf();
    for part in ["config", "cast_aim_v2"] {
        dir.push(part);
        let metadata = match dir.symlink_metadata() {
            Ok(metadata) => metadata,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(0),
            Err(e) => return Err(e),
        };
        #[cfg(windows)]
        let redirected = std::os::windows::fs::MetadataExt::file_attributes(&metadata) & 0x400 != 0;
        #[cfg(not(windows))]
        let redirected = metadata.is_symlink();
        if redirected || !metadata.is_dir() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "Invalid calibration directory"));
        }
    }
    let prefixes = [
        format!("{mode}-"),
        format!("local-{mode}-"),
        format!("reach-{mode}-"),
    ];
    let scoped_prefixes = [
        (format!("view-{mode}-"), true),
        // MovingSpeedStore writes both the unscoped
        // speed-{mode}-{W}x{H}.json and per-direction
        // speed-{mode}-{W}x{H}-{sector}.json.  The direction is part of the
        // filename suffix, so it must be validated before deleting.
        (format!("speed-{mode}-"), false),
    ];
    let sectors = [
        "right", "down_right", "down", "down_left",
        "left", "up_left", "up", "up_right",
    ];
    let is_dimension = |s: &str| !s.starts_with('0') && !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let mut removed = 0;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let scoped_rest = scoped_prefixes
            .iter()
            .find_map(|(prefix, require_sector)| {
                name.strip_prefix(prefix.as_str())
                    .map(|rest| (rest, *require_sector))
            });
        if let Some((rest, require_sector)) = scoped_rest {
            let parsed = rest
                .strip_suffix(".json")
                .and_then(|stem| {
                    let (dimensions, sector) = match stem.split_once('-') {
                        Some((dimensions, sector)) => (dimensions, Some(sector)),
                        None => (stem, None),
                    };
                    if require_sector && sector.is_none() {
                        return None;
                    }
                    let (width, height) = dimensions.split_once('x')?;
                    if !(is_dimension(width) && is_dimension(height)) {
                        return None;
                    }
                    if let Some(sector) = sector {
                        if !sectors.contains(&sector) {
                            return None;
                        }
                    }
                    Some(())
                });
            if parsed.is_some() && entry.file_type()?.is_file() {
                fs::remove_file(entry.path())?;
                removed += 1;
            }
            continue;
        }
        for prefix in &prefixes {
            let Some(rest) = name.strip_prefix(prefix.as_str()) else { continue };
            let Some((width, height)) = rest.strip_suffix(".json").and_then(|s| s.split_once('x')) else { continue };
            if is_dimension(width) && is_dimension(height) && entry.file_type()?.is_file() {
                fs::remove_file(entry.path())?;
                removed += 1;
            }
            break;
        }
    }
    Ok(removed)
}

fn clear_flick_files(root: &std::path::Path, mode: &str) -> std::io::Result<usize> {
    use std::{fs, io};
    let mut dir = root.to_path_buf();
    for part in ["config", "flick_calibration"] {
        dir.push(part);
        let metadata = match dir.symlink_metadata() {
            Ok(metadata) => metadata,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(0),
            Err(e) => return Err(e),
        };
        #[cfg(windows)]
        let redirected = std::os::windows::fs::MetadataExt::file_attributes(&metadata) & 0x400 != 0;
        #[cfg(not(windows))]
        let redirected = metadata.is_symlink();
        if redirected || !metadata.is_dir() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "Invalid calibration directory"));
        }
    }
    let prefix = format!("{mode}-");
    let mut removed = 0;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some((width, height)) = name.to_str()
            .and_then(|s| s.strip_prefix(prefix.as_str()))
            .and_then(|s| s.strip_suffix(".json"))
            .and_then(|s| s.split_once('x')) else { continue };
        let dimension = |s: &str| !s.starts_with('0') && !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
        if dimension(width) && dimension(height) && entry.file_type()?.is_file() {
            fs::remove_file(entry.path())?;
            removed += 1;
        }
    }
    Ok(removed)
}

#[cfg(test)]
#[test]
fn reset_only_selected_flick_mode() {
    use std::fs;
    let root = std::env::temp_dir().join(format!("flick-reset-{}-{}", std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
    assert_eq!(clear_flick_files(&root, "pond").unwrap(), 0);
    let dir = root.join("config/flick_calibration");
    fs::create_dir_all(&dir).unwrap();
    for f in ["pond-1280x720.json", "pond-1920x1200.json", "coastal-1280x720.json",
              "adaptive_pond-1280x720.json", "adaptive_coastal-1280x720.json",
              "pond-1920x1200.json.bak", "pond-1x.json", "settings.json"] {
        fs::write(dir.join(f), "{}").unwrap();
    }
    fs::create_dir(dir.join("pond-800x600.json")).unwrap();
    assert_eq!(clear_flick_files(&root, "pond").unwrap(), 2);
    assert_eq!(clear_flick_files(&root, "pond").unwrap(), 0);
    assert_eq!(clear_flick_files(&root, "coastal").unwrap(), 1);
    assert_eq!(clear_flick_files(&root, "adaptive_pond").unwrap(), 1);
    assert_eq!(clear_flick_files(&root, "adaptive_coastal").unwrap(), 1);
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 4);
    fs::remove_dir_all(&root).unwrap();
}

#[cfg(test)]
#[test]
fn reset_only_selected_cast_aim_mode() {
    use std::fs;
    let root = std::env::temp_dir().join(format!("cast-aim-reset-{}-{}", std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
    assert_eq!(clear_cast_aim_files(&root, "pond").unwrap(), 0);
    let dir = root.join("config/cast_aim_v2");
    fs::create_dir_all(&dir).unwrap();
    let sectors = [
        "right", "down_right", "down", "down_left",
        "left", "up_left", "up", "up_right",
    ];
    // Every production name from CastAimGainStore and MovingSpeedStore.  In
    // particular the real per-view speed key is
    // speed-{mode}-{W}x{H}-{sector}.json, not the fictitious speed-view-*.
    let mut pond = vec![
        "pond-1280x720.json".to_string(),
        "local-pond-1280x720.json".to_string(),
        "reach-pond-1280x720.json".to_string(),
        "speed-pond-1280x720.json".to_string(),
    ];
    let mut coastal = vec![
        "coastal-1280x720.json".to_string(),
        "local-coastal-1280x720.json".to_string(),
        "reach-coastal-1280x720.json".to_string(),
        "speed-coastal-1280x720.json".to_string(),
    ];
    for sector in sectors {
        pond.push(format!("view-pond-1280x720-{sector}.json"));
        pond.push(format!("speed-pond-1280x720-{sector}.json"));
        coastal.push(format!("view-coastal-1280x720-{sector}.json"));
        coastal.push(format!("speed-coastal-1280x720-{sector}.json"));
    }
    for name in pond.iter().chain(coastal.iter()) {
        fs::write(dir.join(name), "{}").unwrap();
    }
    let decoys = [
        "pond-1920x1200.json.bak",
        "pond-1x.json",
        "pond-01280x720.json",
        "local-pond-x.json",
        "settings.json",
        "view-pond-1280x720.json",
        "view-pond-1280x720-diagonal.json",
        "view-pond-1280x720-left.json.bak",
        "speed-pond-1280x720-diagonal.json",
        "speed-pond-1280x720-left.json.bak",
        "speed-view-pond-1280x720-left.json",
    ];
    for name in decoys {
        fs::write(dir.join(name), "{}").unwrap();
    }
    fs::create_dir(dir.join("pond-800x600.json")).unwrap();
    assert_eq!(clear_cast_aim_files(&root, "pond").unwrap(), pond.len());
    assert_eq!(clear_cast_aim_files(&root, "pond").unwrap(), 0);
    for name in &pond {
        assert!(!dir.join(name).exists(), "failed to clear {name}");
    }
    for name in &coastal {
        assert!(dir.join(name).exists(), "wrong mode was cleared: {name}");
    }
    assert_eq!(clear_cast_aim_files(&root, "pond").unwrap(), 0);
    assert_eq!(clear_cast_aim_files(&root, "coastal").unwrap(), coastal.len());
    for name in decoys {
        assert!(dir.join(name).exists(), "invalid name was removed: {name}");
    }
    assert!(dir.join("pond-800x600.json").is_dir());
    assert_eq!(fs::read_dir(&dir).unwrap().count(), decoys.len() + 1);
    fs::remove_dir_all(&root).unwrap();
}

/// Own the active run from admission through collection of the last appended task.
pub struct Reservation {
    state: Arc<MaaState>,
    instance: String,
    id: String,
    stop: crate::StopSignal,
}

impl Reservation {
    /// Lock order is installation then instances. No native work is submitted between
    /// checking availability and publishing the active run.
    pub fn acquire(
        state: &Arc<MaaState>,
        instance: &str,
        run: crate::ActiveRun,
        events: &crate::EventBus,
    ) -> Result<Self, AdmissionError> {
        let reservation = {
            let installing = state
                .installing
                .lock()
                .map_err(|_| AdmissionError::Unavailable)?;
            let mut instances = state
                .instances
                .lock()
                .map_err(|_| AdmissionError::Unavailable)?;
            if state.runs.is_closed() {
                return Err(AdmissionError::Closing);
            }
            if *installing {
                return Err(AdmissionError::Updating);
            }
            if instances.values().any(InstanceRuntime::busy) {
                return Err(AdmissionError::Busy);
            }
            let runtime = instances.entry(instance.to_owned()).or_default();
            let reservation = Self {
                state: Arc::clone(state),
                instance: instance.to_owned(),
                id: run.id.clone(),
                stop: Default::default(),
            };
            runtime.task_run_state = Default::default();
            runtime.stop = reservation.stop.clone();
            runtime.active_run = Some(run);
            runtime.preparing = true;
            runtime.connection = None;
            reservation
        };
        crate::emit_state_changed(events, instance, "preparing");
        Ok(reservation)
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    fn owns_task(&self, id: i64) -> impl Fn() -> bool + Send + 'static {
        let state = Arc::downgrade(&self.state);
        let instance = self.instance.clone();
        let run = self.id.clone();
        let stop = self.stop.clone();
        move || {
            let Some(state) = state.upgrade() else { return false };
            !stop.requested() && state.instances.lock().is_ok_and(|instances| {
                instances.get(&instance).is_some_and(|runtime| {
                    runtime.active_run.as_ref().is_some_and(|active| active.id == run)
                        && runtime.task_run_state.pending_task_ids.contains(&id)
                })
            })
        }
    }

    fn finished_ids(&self, tasker: &maapetit_hdr::BoundTasker) -> Option<Box<[i64]>> {
        let instances = self
            .state
            .instances
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if tasker.running() {
            return None;
        }
        let runtime = instances.get(&self.instance)?;
        debug_assert_eq!(
            runtime.active_run.as_ref().map(|run| &run.id),
            Some(&self.id)
        );
        Some(
            runtime
                .task_run_state
                .pending_task_ids
                .clone()
                .into_boxed_slice(),
        )
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        if let Ok(mut instances) = self.state.instances.lock() {
            if let Some(runtime) = instances.get_mut(&self.instance) {
                if runtime.active_run.as_ref().is_some_and(|v| v.id == self.id) {
                    runtime.pending = None;
                    runtime.active_run = None;
                    runtime.preparing = false;
                    runtime.connection = None;
                }
            }
        }
    }
}

impl Reservation {
    pub fn signal(&self) -> &crate::StopSignal {
        &self.stop
    }

    pub fn check(&self) -> Result<(), String> {
        if self.state.runs.is_closed() || self.stop.requested() {
            return Err("MXU_PRE_ACTION_CANCELLED".into());
        }
        Ok(())
    }
}

impl Reservation {
    /// Install the one-shot handoff before acknowledging preparation.
    pub fn listen(&self) -> Result<tokio::sync::oneshot::Receiver<Prepared>, String> {
        let mut instances = self.state.instances.lock().map_err(|e| e.to_string())?;
        let runtime = instances
            .get_mut(&self.instance)
            .ok_or("Instance not found")?;
        if runtime.stop.requested() || runtime.pending.is_some() {
            return Err("MXU_PRE_ACTION_CANCELLED".into());
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        runtime.pending = Some(tx);
        Ok(rx)
    }
}

impl MaaState {
    /// A stale preparation cannot submit work to a later reservation.
    pub fn submit_prepared(&self, run: &str, prepared: Prepared) -> Result<(), String> {
        let mut instances = self.instances.lock().map_err(|e| e.to_string())?;
        let runtime = instances
            .get_mut(&prepared.request.instance_id)
            .ok_or("Instance not found")?;
        if runtime.active_run.as_ref().map(|r| r.id.as_str()) != Some(run)
            || runtime.stop.requested()
        {
            return Err("MXU_PRE_ACTION_CANCELLED".into());
        }
        runtime
            .pending
            .take()
            .ok_or("任务已提交")?
            .send(prepared)
            .map_err(|_| "MXU_PRE_ACTION_CANCELLED".into())
    }

    /// Capture the cancellation signal before launching an external process.
    pub fn preparation_signal(
        &self,
        instance: &str,
        run: &str,
    ) -> Result<crate::StopSignal, String> {
        let instances = self.instances.lock().map_err(|e| e.to_string())?;
        let runtime = instances.get(instance).ok_or("Instance not found")?;
        runtime.check_setup(Some(run))?;
        Ok(runtime.stop.clone())
    }
}

/// Reserve exclusive installation while no run owns the framework.
pub fn try_begin_update_install(state: &MaaState) -> Result<bool, String> {
    let mut installing = state.installing.lock().map_err(|e| e.to_string())?;
    if *installing || has_running_tasks(state)? {
        return Ok(false);
    }
    *installing = true;
    Ok(true)
}

/// 释放更新安装锁的核心实现（不依赖 Tauri）。
pub fn end_update_install(state: &MaaState) -> Result<(), String> {
    *state.installing.lock().map_err(|e| e.to_string())? = false;
    Ok(())
}

/// 检查当前是否正处于更新安装阶段（供非阻断完整性复检跳过更新期）。
pub fn is_update_installing(state: &MaaState) -> bool {
    state.installing.lock().map(|guard| *guard).unwrap_or(false)
}

pub fn verify_update_restart(state: &MaaState) -> Result<(), String> {
    let installing = state.installing.lock().map_err(|e| e.to_string())?;
    if !*installing {
        return Err("更新安装锁已释放，已取消重启。".to_string());
    }
    if has_running_tasks(state)? {
        return Err("检测到任务正在运行，等待任务结束后再自动安装重启。".to_string());
    }
    Ok(())
}

/// Own the originally submitted IDs and native handles through result collection.
pub struct TaskGroup {
    jobs: Jobs,
    reservation: Reservation,
}

impl TaskGroup {
    /// Consuming the reservation prevents submitting a second group with it.
    pub async fn submit(
        reservation: Reservation,
        events: std::sync::Arc<crate::EventBus>,
        mut request: crate::TaskStart,
    ) -> Result<Self, String> {
        if request.instance_id != reservation.instance {
            return Err("实例与预约不一致".into());
        }
        reservation.check()?;
        {
            let mut instances = reservation
                .state
                .instances
                .lock()
                .map_err(|e| e.to_string())?;
            let runtime = instances
                .get_mut(&reservation.instance)
                .ok_or("Instance not found")?;
            runtime.check_setup(Some(&reservation.id))?;
            runtime.preparing = false;
            runtime.connection = None;
        }
        request.pi_envs.get_or_insert_with(Default::default).insert(
            "PI_MAAPETIT_RUN_PLAN".into(),
            serde_json::json!({
                "schema_version":1, "id":reservation.id, "instance":reservation.instance,
                "entries":request.tasks.iter().map(|task|task.entry.as_str()).collect::<Vec<_>>()
            })
            .to_string(),
        );
        let jobs = match super::maa_agent::start_tasks(events, &reservation.state, request).await {
            Ok(jobs) => jobs,
            Err(error) => {
                let state = Arc::clone(&reservation.state);
                let instance = reservation.instance.clone();
                match tokio::task::spawn_blocking(move || {
                    super::maa_agent::stop_agent(&state, &instance)
                })
                .await
                {
                    Ok(Err(cleanup)) => log::warn!("Agent cleanup failed: {cleanup}"),
                    Err(join_err) => log::warn!("Agent cleanup join failed: {join_err}"),
                    Ok(Ok(())) => {}
                }
                reservation.check()?;
                return Err(error);
            }
        };
        Ok(Self { jobs, reservation })
    }

    /// Apply the host setting only to groups with accepted non-resident tasks.
    #[cfg(windows)]
    pub fn hold_power(&mut self, mode: Option<&str>) {
        if self.jobs.regular && !self.stopped() && self.running() {
            self.jobs.power = super::task_power::TaskPower::for_queue(mode);
        }
    }

    /// Release before waiting for native cancellation to settle.
    #[cfg(windows)]
    pub fn release_power(&mut self) {
        self.jobs.power = None;
    }

    pub fn submitted(&self) -> &crate::SubmittedJobs {
        &self.jobs.submitted
    }

    /// IDs accepted by MaaFramework.
    pub fn ids(&self) -> &[i64] {
        &self.jobs.ids
    }
    /// Recheck the live reservation, including tasks appended after submission.
    pub fn next_no_catch(
        &mut self,
    ) -> Option<(crate::NoCatch, crate::FishingScene, impl Fn() -> bool + Send + 'static)> {
        let events = &mut self.jobs.timeouts;
        if !events.has_changed().ok()? {
            return None;
        }
        let event = (*events.borrow_and_update())?;
        if !event.active {
            return None;
        }
        let latest = events.clone();
        let owned = self.reservation.owns_task(event.task);
        let tasker = self.jobs.tasker.clone();
        let live_scene = move || {
            if !owned() {
                return None;
            }
            let detail = tasker.get_task_detail(event.task).ok()??;
            let scene = crate::FishingScene::running(&detail)?;
            if !owned()
                || !matches!(latest.has_changed(), Ok(false))
                || *latest.borrow() != Some(event)
            {
                return None;
            }
            Some(scene)
        };
        let scene = live_scene()?;
        Some((event, scene, move || live_scene() == Some(scene)))
    }

    pub fn selected_task_key(&self, task: i64) -> Option<String> {
        let instances = self.reservation.state.instances.lock().ok()?;
        let runtime = instances.get(&self.reservation.instance)?;
        if runtime.active_run.as_ref()?.id != self.reservation.id {
            return None;
        }
        runtime.task_run_state.mappings.get(&task).cloned()
    }

    /// Resolve a selected task against this reservation and native task status.
    pub fn running_task_id(&self, selected: &str) -> Option<i64> {
        let ids: Vec<_> = {
            let instances = self.reservation.state.instances.lock().ok()?;
            let runtime = instances.get(&self.reservation.instance)?;
            let run = runtime.active_run.as_ref()?;
            if run.id != self.reservation.id {
                return None;
            }
            runtime
                .task_run_state
                .mappings
                .iter()
                .filter_map(|(id, key)| (key == selected).then_some(*id))
                .collect()
        };
        let mut running = None;
        for id in ids {
            if matches!(
                TaskStatus::query(&self.jobs.tasker, id).ok()?,
                TaskStatus::Running
            ) && running.replace(id).is_some()
            {
                return None;
            }
        }
        running
    }

    /// Recheck progress eligibility after the asynchronous journal read.
    pub fn progress_guard(
        &self,
        task: Option<i64>,
        entry: &'static str,
    ) -> impl FnOnce() -> bool + use<> {
        let stop = self.reservation.stop.clone();
        let tasker = self.jobs.tasker.clone();
        move || {
            if stop.requested() || !tasker.running() {
                return false;
            }
            task.is_none_or(|id| {
                matches!(TaskStatus::query(&tasker, id), Ok(TaskStatus::Running))
                    && tasker
                        .get_task_detail(id)
                        .ok()
                        .flatten()
                        .is_some_and(|detail| detail.entry == entry)
            })
        }
    }

    /// Resolve native entries while the group still owns its tasker.
    pub fn ids_for_entries(&self, entries: &[&str]) -> Option<Vec<i64>> {
        let mut ids = Vec::new();
        for &id in self.ids() {
            let detail = self.jobs.tasker.get_task_detail(id).ok()??;
            if entries.contains(&detail.entry.as_str()) {
                ids.push(id);
            }
        }
        Some(ids)
    }

    /// Includes failed submissions, which have no native ID.
    pub fn expected(&self) -> usize {
        self.jobs.expected
    }
    /// Query this group's task IDs even if the instance has since been replaced.
    pub fn statuses(&self) -> Box<[TaskStatus]> {
        self.jobs
            .ids
            .iter()
            .map(|id| TaskStatus::query(&self.jobs.tasker, *id).unwrap_or(TaskStatus::Failed))
            .collect()
    }
    /// The stop signal is scoped to the original group.
    pub fn stopped(&self) -> bool {
        self.reservation.stop.requested()
    }
    pub fn stop_reason(&self) -> Option<crate::StopReason> {
        self.reservation.stop.reason()
    }
    pub fn exit_requested(&self) -> bool {
        self.reservation.stop.exit_requested()
    }
    /// Target this group's retained handle even when the requesting client disconnects.
    pub fn request_stop(&self) -> Result<(), String> {
        self.jobs
            .tasker
            .post_stop()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    /// Pending tasks are included while the framework processes the queue.
    pub fn running(&mut self) -> bool {
        // Serialize the final running check with post_task, including late additions.
        let Some(ids) = self.reservation.finished_ids(&self.jobs.tasker) else {
            return true;
        };
        if let Some(appended) = ids.get(self.jobs.ids.len()..) {
            self.jobs.expected = self.jobs.submitted.append(self.jobs.expected, appended);
        }
        self.jobs.ids = ids;
        false
    }
}

#[cfg(test)]
mod update_activity_tests {
    use super::*;

    #[test]
    fn appended_task_belongs_only_to_its_live_reservation() {
        let state = Arc::new(MaaState::default());
        let events = crate::EventBus::new(8);
        let run = crate::ActiveRun {
            id: "run".into(),
            trigger: crate::RunTrigger::Manual,
            started_at: 42,
            policy: None,
        };
        let permit = Reservation::acquire(&state, "i", run, &events).unwrap();
        let current = permit.owns_task(7);
        assert!(!current());
        let mut instances = state.instances.lock().unwrap();
        instances.get_mut("i").unwrap().task_run_state.register(7, None);
        drop(instances);
        assert!(current());
        drop(permit);
        assert!(!current());
    }

    #[test]
    fn accepted_submission_survives_late_cleanup_before_receiver_polls() {
        let state = Arc::new(MaaState::default());
        let events = crate::EventBus::new(8);
        let run = crate::ActiveRun {
            id: "run".into(),
            trigger: crate::RunTrigger::Manual,
            started_at: 42,
            policy: None,
        };
        let permit = Reservation::acquire(&state, "i", run, &events).unwrap();
        let mut rx = permit.listen().unwrap();
        let (reply, _accepted) = tokio::sync::oneshot::channel();
        let request = crate::TaskStart {
            instance_id: "i".into(),
            tasks: vec![],
            agent_configs: None,
            cwd: String::new(),
            tcp_compat_mode: false,
            pi_envs: None,
            reset_state: true,
            controller_info: None,
        };
        state
            .submit_prepared("run", Prepared { request, reply })
            .unwrap();
        use crate::StopReason::*;
        for reason in [PreparationFailed, PreparationCancelled, Expired, ExplorationRestart] {
            assert_eq!(
                crate::request_stop(&state, "i", "run", reason).unwrap(),
                crate::StopOutcome::NoLongerActive
            );
        }
        permit.check().unwrap();
        assert_eq!(rx.try_recv().unwrap().request.instance_id, "i");
        assert_eq!(
            crate::stop_task(&state, "i", "run").unwrap(),
            crate::StopOutcome::Requested
        );
    }

    #[test]
    fn preparation_is_visible_and_cancellable_before_a_native_task_exists() {
        let state = std::sync::Arc::new(MaaState::default());
        let events = crate::EventBus::new(8);
        crate::create_instance(&state, "i").unwrap();
        let run = crate::ActiveRun {
            id: "run".into(),
            trigger: crate::RunTrigger::Schedule,
            started_at: 42,
            policy: Some("daily".into()),
        };
        let permit = Reservation::acquire(&state, "i", run, &events).unwrap();
        let snapshot = crate::get_instance_state(&state, "i").unwrap();
        assert!(snapshot.is_running && matches!(snapshot.phase, crate::RunPhase::Preparing));
        assert_eq!(snapshot.active_run.unwrap().id, "run");
        assert!(crate::destroy_resource(&state, "i", None).is_err());
        assert!(crate::destroy_instance(&state, "i").is_err());
        assert_eq!(
            crate::stop_task(&state, "i", "old").unwrap(),
            crate::StopOutcome::NoLongerActive
        );
        permit.check().unwrap();
        let signal = state.preparation_signal("i", "run").unwrap();
        assert_eq!(
            crate::stop_task(&state, "i", "run").unwrap(),
            crate::StopOutcome::Requested
        );
        assert_eq!(
            crate::stop_task(&state, "i", "run").unwrap(),
            crate::StopOutcome::AlreadyStopping
        );
        assert!(signal.requested());
        assert!(permit.check().is_err());
        assert!(matches!(
            crate::get_instance_state(&state, "i").unwrap().phase,
            crate::RunPhase::Stopping
        ));
        drop(permit);
        assert!(matches!(
            crate::get_instance_state(&state, "i").unwrap().phase,
            crate::RunPhase::Idle
        ));
        assert!(try_begin_update_install(&state).unwrap());
    }

    #[test]
    fn connections_cannot_publish_after_replacement_stop_or_handover() {
        let state = std::sync::Arc::new(MaaState::default());
        let events = crate::EventBus::new(8);
        crate::create_instance(&state, "i").unwrap();
        let mut stale = state
            .instances
            .lock()
            .unwrap()
            .get_mut("i")
            .unwrap()
            .begin_connection(None)
            .unwrap();
        for id in ["first", "second"] {
            let run = crate::ActiveRun {
                id: id.into(),
                trigger: crate::RunTrigger::Manual,
                started_at: 0,
                policy: None,
            };
            let _permit = Reservation::acquire(&state, "i", run, &events).unwrap();
            {
                let mut instances = state.instances.lock().unwrap();
                let runtime = instances.get_mut("i").unwrap();
                assert!(runtime.check_setup(None).is_err());
                assert!(runtime.check_setup(Some("foreign")).is_err());
                let older = runtime.begin_connection(Some(id)).unwrap();
                let latest = runtime.begin_connection(Some(id)).unwrap();
                assert!(runtime.finish_connection(&stale).is_err());
                assert!(runtime.finish_connection(&older).is_err());
                runtime.finish_connection(&latest).unwrap();
                stale = runtime.begin_connection(Some(id)).unwrap();
            }
            crate::stop_task(&state, "i", id).unwrap();
            assert!(state
                .instances
                .lock()
                .unwrap()
                .get_mut("i")
                .unwrap()
                .finish_connection(&stale)
                .is_err());
        }
    }

    #[test]
    fn exploration_restart_only_stops_the_observed_running_assist() {
        use crate::StopOutcome::{NoLongerActive, Requested};
        let state = Arc::new(MaaState::default());
        let events = crate::EventBus::new(8);
        for id in ["other", "maapetit-exploration"] {
            let run = crate::ActiveRun {
                id: "current".into(),
                trigger: crate::RunTrigger::Manual,
                started_at: 0,
                policy: None,
            };
            let permit = Reservation::acquire(&state, id, run, &events).unwrap();
            let restart = |run| {
                crate::request_stop(&state, id, run, crate::StopReason::ExplorationRestart).unwrap()
            };
            assert_eq!(restart("current"), NoLongerActive);
            let set_status = |status: &str| {
                let mut instances = state.instances.lock().unwrap();
                let runtime = instances.get_mut(id).unwrap();
                runtime.task_run_state.overall_status = Some(status.into());
            };
            set_status("Failed");
            assert_eq!(restart("current"), NoLongerActive);
            set_status("Running");
            assert_eq!(restart("stale"), NoLongerActive);
            if id == "other" {
                assert_eq!(restart("current"), NoLongerActive);
            } else {
                assert_eq!(restart("current"), Requested);
                assert_eq!(permit.signal().reason(), Some(crate::StopReason::ExplorationRestart));
            }
        }
    }

    #[test]
    fn self_stop_only_accepts_a_task_owned_by_the_current_run() {
        let state = std::sync::Arc::new(MaaState::default());
        let events = crate::EventBus::new(8);
        crate::create_instance(&state, "i").unwrap();
        for task in [41, 42] {
            let run = crate::ActiveRun {
                id: task.to_string(),
                trigger: crate::RunTrigger::Manual,
                started_at: 0,
                policy: None,
            };
            let permit = Reservation::acquire(&state, "i", run, &events).unwrap();
            let signal = state.preparation_signal("i", &task.to_string()).unwrap();
            state
                .instances
                .lock()
                .unwrap()
                .get_mut("i")
                .unwrap()
                .task_run_state
                .register(task, None);
            assert!(!crate::stop_from_action(&state, "i", task - 1, true));
            permit.check().unwrap();
            assert!(crate::stop_from_action(&state, "i", task, true));
            assert!(signal.requested() && signal.exit_requested());
        }
    }

    #[test]
    fn update_install_and_task_start_are_mutually_exclusive() {
        let state = MaaState::default();
        let state = Arc::new(state);
        let events = crate::EventBus::new(8);
        let acquire = |id: &str| {
            Reservation::acquire(
                &state,
                id,
                crate::ActiveRun {
                    id: id.into(),
                    trigger: crate::RunTrigger::Manual,
                    started_at: 0,
                    policy: None,
                },
                &events,
            )
        };
        let first = acquire("a").unwrap();
        assert!(matches!(acquire("b"), Err(AdmissionError::Busy)));
        assert!(!state.instances.lock().unwrap().contains_key("b"));
        assert!(!try_begin_update_install(&state).unwrap());
        drop(first);
        assert!(try_begin_update_install(&state).unwrap());
        assert!(matches!(acquire("b"), Err(AdmissionError::Updating)));
        verify_update_restart(&state).unwrap();
        end_update_install(&state).unwrap();
        assert!(verify_update_restart(&state).is_err());
        drop(acquire("b").unwrap());
        state.runs.close();
        assert!(matches!(acquire("a"), Err(AdmissionError::Closing)));
    }
}
