//! Headless execution of saved instances without a browser or a WebView.
use super::{
    delivery::{FishingMode, Summary},
    history::{Outcome, Run, Trigger},
    options::items,
    prepare::Saved,
    schedule, RunPlan,
};
use maapetit_config::AppConfigState;
use maapetit_maa::{self as maa, EventBus, MaaState};
use std::{sync::Arc, time::Duration};

/// Borrow host-owned services for the lifetime of a scheduled run.
struct Runner {
    config: Arc<AppConfigState>,
    maa: Arc<MaaState>,
    events: Arc<EventBus>,
}

fn start_error(id: &str, stop: &maa::StopSignal, error: String) -> Outcome {
    use maa::StopReason::*;
    match stop.reason() {
        Some(User | Exit | PreparationCancelled | ExplorationRestart) => return Outcome::Stopped,
        Some(Expired) => log::warn!("Preparation expired for {id}"),
        Some(PreparationFailed) => log::warn!("Client preparation failed for {id}"),
        None => log::error!("Failed to start {id}: {error}"),
    }
    Outcome::Rejected
}

fn should_notify(outcome: Outcome, reason: Option<maa::StopReason>) -> bool {
    !matches!(
        (outcome, reason),
        (Outcome::Stopped, Some(maa::StopReason::ExplorationRestart))
    )
}

struct ProgressTimer {
    task: Box<str>,
    native_id: Option<i64>,
    mode: FishingMode,
    interval: Duration,
    started: i64,
    next: tokio::time::Instant,
}

impl ProgressTimer {
    fn tick(
        timer: &mut Option<Self>,
        task: &str,
        native_id: Option<i64>,
        mode: FishingMode,
        interval: Duration,
    ) -> Option<(FishingMode, i64)> {
        let now = tokio::time::Instant::now();
        if let Some(active) = timer {
            if active.task.as_ref() == task
                && active.native_id == native_id
                && active.mode == mode
                && active.interval == interval
            {
                if now < active.next {
                    return None;
                }
                active.next = now + interval;
                return Some((mode, active.started));
            }
        }
        *timer = Some(Self {
            task: task.into(),
            native_id,
            mode,
            interval,
            started: chrono::Utc::now().timestamp_millis(),
            next: now + interval,
        });
        None
    }
}

impl Runner {
    /// Resolve the running selected task only when the user has enabled progress reports.
    fn fishing_interval(
        &self,
        id: &str,
        timer: &mut Option<ProgressTimer>,
        group: &maa::TaskGroup,
    ) -> Option<(FishingMode, i64, Option<i64>)> {
        let previous = timer.take();
        let snapshot = self.config.snapshot();
        let data = &snapshot.value;
        if data["settings"]["externalNotification"]["delivery"]["enable"] != true {
            return None;
        }
        let instance = items(&data["instances"]).iter().find(|v| v["id"] == id)?;
        let state = maa::get_instance_state(&self.maa, id).ok()?;
        let (key, mode, interval) = items(&instance["tasks"]).iter().find_map(|task| {
            let key = task["id"].as_str()?;
            if state.task_run_state.statuses.get(key)?.as_str() != "running" {
                return None;
            }
            let (mode, interval) = FishingMode::interval(task)?;
            Some((key, mode, interval))
        })?;
        let native_id = group.running_task_id(key);
        if mode == FishingMode::BazaarBridge && native_id.is_none() {
            return None;
        }
        *timer = previous;
        ProgressTimer::tick(timer, key, native_id, mode, interval)
            .map(|(mode, start)| (mode, start, native_id))
    }

    async fn launch(&self, id: &str, permit: maa::Reservation) -> Result<maa::TaskGroup, String> {
        let snapshot = self.config.snapshot();
        let saved = Saved::resolve(&self.config, &snapshot, id)?;
        let (request, launch) = saved.scheduled_start(&self.maa)?;
        let plan = RunPlan::parse(&self.config, request)?;
        let run_id = permit.id();
        permit.check()?;
        saved
            .connect(&self.maa, &self.events, run_id, launch)
            .await?;
        permit.check()?;
        let paths = saved.resource_paths()?;
        if !maa::matches_resource(&self.maa, id, &paths)? {
            maa::destroy_resource(&self.maa, id, Some(run_id))?;
            let events = Arc::clone(&self.events);
            let callback = Arc::new(move |message: &str, details: &str| {
                maa::emit_callback_event(&events, message, details)
            });
            let jobs = maa::load_resource(
                &self.maa,
                id,
                &paths,
                Some(run_id),
                callback,
                Some(&self.events),
            )?;
            if jobs.len() != paths.len() {
                maa::destroy_resource(&self.maa, id, Some(run_id))?;
                return Err("资源提交不完整".into());
            }
        }
        tokio::time::timeout(Duration::from_secs(60), async {
            loop {
                permit.check()?;
                let state = maa::get_instance_state(&self.maa, id)?;
                if state.connected
                    && state.resource_loaded
                    && maa::matches_resource(&self.maa, id, &paths)?
                {
                    return Ok::<(), String>(());
                }
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
        })
        .await
        .map_err(|_| "控制器或资源初始化超时")??;
        saved.check_current()?;
        if maa::is_running(&self.maa, id)? {
            return Err("实例正在运行".into());
        }
        maapetit_core::integrity::trigger_fast_recheck_async(
            self.events.clone(),
            maa::is_update_installing(&self.maa),
        );
        maa::TaskGroup::submit(permit, self.events.clone(), plan.0).await
    }

    /// Admit triggers in clock order, before spawning work that may run out of order.
    fn dispatch(
        self: &Arc<Self>,
        id: Box<str>,
        trigger: Trigger,
        policy: Option<Box<str>>,
    ) -> tokio::task::JoinHandle<()> {
        use maa::AdmissionError;
        let runner = Arc::clone(self);
        let run = Run::new(&id, trigger);
        let admission = maa::Reservation::acquire(&self.maa, &id, run.active(policy), &self.events);
        self.maa.runs.spawn(async move {
            let fishing = maapetit_account::track_fishing_run(run.id());
            let result = match admission {
                Ok(permit) => {
                    let stop = permit.signal().clone();
                    runner
                        .launch(&id, permit)
                        .await
                        .map_err(|e| start_error(&id, &stop, e))
                }
                Err(
                    reason @ (AdmissionError::Busy
                    | AdmissionError::Updating
                    | AdmissionError::Closing),
                ) => {
                    log::info!("Skipping {trigger:?} for {id}: {reason}");
                    run.finish(Err(Outcome::Skipped))
                        .save(runner.config.data())
                        .await;
                    return;
                }
                Err(error) => {
                    log::error!("Failed to admit {id}: {error}");
                    Err(Outcome::Rejected)
                }
            };
            runner.report(&id, run, result, fishing).await;
        })
    }

    /// Observe a group independently of the HTTP connection that submitted it.
    async fn report(
        &self,
        id: &str,
        run: Run,
        mut result: Result<maa::TaskGroup, Outcome>,
        fishing: maapetit_account::FishingRun,
    ) {
        if let Ok(group) = &mut result {
            #[cfg(windows)]
            group.hold_power(
                self.config.snapshot().value["globalOptionValues"]["TaskKeepAwake"]["caseName"]
                    .as_str(),
            );
            log::info!("Started {id} with {} tasks", group.ids().len());
            let mut timer = None;
            let mut sending = tokio::task::JoinSet::new();
            let mut timeouts = super::no_catch::Episodes::default();
            let mut stopping = None;
            let mut retry = tokio::time::Instant::now();
            let mut force_killed = false;
            while group.running() {
                if group.stopped() {
                    sending.abort_all();
                    #[cfg(windows)]
                    group.release_power();
                    let now = tokio::time::Instant::now();
                    let since = *stopping.get_or_insert(now);
                    if !force_killed && now.duration_since(since) >= Duration::from_secs(5) {
                        force_killed = true;
                        // Terminate child processes first without destroying BoundAgentClient
                        // while MaaTasker is still running, avoiding native IPC use-after-free.
                        let maa = Arc::clone(&self.maa);
                        let instance_id = id.to_owned();
                        match tokio::task::spawn_blocking(move || {
                            maa::terminate_agent_processes(&maa, &instance_id)
                        })
                        .await
                        {
                            Ok(Ok(())) => {}
                            Ok(Err(error)) => {
                                log::warn!("Agent process termination for {id}: {error}");
                            }
                            Err(error) => {
                                log::warn!("Agent process termination task for {id}: {error}");
                            }
                        }
                    }
                    if now >= retry {
                        if let Err(error) = group.request_stop() {
                            log::warn!("Stopping {id}: {error}");
                        }
                        retry = now + Duration::from_millis(800);
                    }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                }
                timeouts.poll(group, &self.config, run.id(), id);
                if let Some((mode, start, task)) = self.fishing_interval(id, &mut timer, group) {
                    while sending.try_join_next().is_some() {}
                    if sending.is_empty() {
                        let summary = Summary::progress(mode, start, &run, task);
                        if let Some(plan) = summary.plan(&self.config) {
                            let config = Arc::clone(&self.config);
                            let current = group.progress_guard(task, mode.entry());
                            sending.spawn(async move {
                                summary.send_if_current(&config, plan, current).await;
                            });
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            // The group still owns the activity guard, so a successor cannot lose its agents.
            // Disconnect/destroy BoundAgentClient only after `group.running()` is false, and
            // run the blocking SDK teardown off Tokio worker threads.
            let maa = Arc::clone(&self.maa);
            let instance_id = id.to_owned();
            match tokio::task::spawn_blocking(move || maa::stop_agent(&maa, &instance_id)).await {
                Ok(Ok(())) => {}
                Ok(Err(error)) => log::warn!("Agent cleanup for {id}: {error}"),
                Err(error) => log::warn!("Agent cleanup task for {id}: {error}"),
            }
        }
        let record = run.finish(result.as_ref().map_err(|&outcome| outcome));
        let exit = result.as_ref().is_ok_and(maa::TaskGroup::exit_requested);
        if exit {
            // Close admission while we still own the run, before a successor can start.
            self.maa.runs.close();
        }
        let mut summary =
            Summary::final_run(&record, result.as_ref().ok().map(maa::TaskGroup::submitted));
        if let Ok(group) = &result {
            summary.final_fishing(&record, group);
        }
        let reason = result.as_ref().ok().and_then(|group| group.stop_reason());
        let notification = if should_notify(record.outcome, reason) {
            summary.plan(&self.config)
        } else {
            None
        };
        drop(fishing);
        drop(result);
        let outcome = record.outcome.preference();
        record.save(self.config.data()).await;
        log::info!("Finished {id}: {outcome}");
        maa::emit_state_changed(&self.events, id, "run-finished");
        if exit {
            self.events.emit(maa::CoreEvent::ExitAfterRun {
                instance_id: id.to_owned(),
            });
        } else if let Some(plan) = notification.filter(|_| !self.maa.runs.is_closed()) {
            summary.send(&self.config, plan).await;
        }
    }
}

/// Stop accepting work and drain native job observers before releasing framework state.
pub async fn shutdown(maa: &MaaState) {
    maa.runs.close();
    if maa.runs.is_empty() {
        return;
    }
    if let Ok(states) = maa::get_all_states(maa) {
        for (id, state) in &states.instances {
            let Some(active) = &state.active_run else {
                continue;
            };
            if let Err(error) = maa::stop_task(maa, id, &active.id) {
                log::warn!("Stopping {id}: {error}");
            }
        }
    }
    if tokio::time::timeout(Duration::from_secs(8), maa.runs.wait())
        .await
        .is_err()
    {
        log::warn!("Timed out waiting for {} run workers", maa.runs.len());
    }
}

/// Run a host-owned clock and execution queue. Only the host reads launch arguments.
pub async fn unattended(
    config: Arc<AppConfigState>,
    maa: Arc<MaaState>,
    events: Arc<EventBus>,
    startup: Option<Box<str>>,
    on_startup_finished: impl Fn() + Send + 'static,
) {
    super::apply_capture_settings(&config);
    let runner = Runner {
        config: config.clone(),
        maa,
        events,
    };
    let mut catches = runner.events.agent_events();
    let notifications = super::delivery::radiant(&config, &mut catches);
    let runner = Arc::new(runner);
    let startup = startup.map(|id| runner.dispatch(id, Trigger::Startup, None));
    // Admission is synchronous. Every claimed slot gets a tracked worker, even
    // when another run owns the controller and the outcome is Skipped.
    let clock = schedule::run(Arc::clone(&config), move |trigger| {
        let work = runner.dispatch(trigger.instance, Trigger::Schedule, Some(trigger.policy));
        tokio::spawn(async move {
            if let Err(err) = work.await {
                log::error!("Scheduled execution failed: {err}");
            }
        });
    });
    let clock = async {
        tokio::select! {
            biased;
            () = clock => (),
            () = notifications => (),
        }
    };
    tokio::pin!(clock);
    if let Some(work) = startup {
        tokio::select! {
            () = &mut clock => return,
            result = work => {
                if let Err(err) = result {
                    log::error!("Startup execution failed: {err}");
                }
                on_startup_finished();
            }
        }
    }
    clock.await;
}

/// Reserve the run before the desktop or browser starts discovery and preparation.
/// A dropped client cannot leave the host reserved indefinitely.
pub async fn begin_manual(
    config: &Arc<AppConfigState>,
    events: Arc<EventBus>,
    maa: &Arc<MaaState>,
    id: String,
) -> Result<String, String> {
    begin_manual_until(config, events, maa, id, |_| {
        tokio::time::sleep(Duration::from_secs(1800))
    })
    .await
}

/// Only preparation depends on a client. After handoff the host owns the run.
pub async fn begin_manual_until<F: std::future::Future<Output = ()> + Send + 'static>(
    config: &Arc<AppConfigState>,
    events: Arc<EventBus>,
    maa: &Arc<MaaState>,
    id: String,
    expires: impl FnOnce(String) -> F + Send + 'static,
) -> Result<String, String> {
    if id.trim().is_empty() {
        return Err("缺少实例".into());
    }
    let runner = Runner {
        config: config.clone(),
        events,
        maa: maa.clone(),
    };
    let (ready, started) = tokio::sync::oneshot::channel();
    maa.runs.spawn(async move {
        let run = Run::new(&id, Trigger::Manual);
        let active = run.active(None);
        let run_id = active.id.clone();
        let reservation = maa::Reservation::acquire(&runner.maa, &id, active, &runner.events)
            .map_err(|error| error.to_string())
            .and_then(|permit| Ok((permit.listen()?, permit)));
        let (mut rx, permit) = match reservation {
            Ok(pair) => pair,
            Err(error) => {
                let _ = ready.send(Err(error));
                return;
            }
        };
        let stop = permit.signal().clone();
        let expire = || maa::request_stop(&runner.maa, &id, &run_id, maa::StopReason::Expired);
        let prepared = if ready.send(Ok(run_id.clone())).is_err() {
            let _ = expire();
            None
        } else {
            tokio::select! {
                biased;
                result = &mut rx => result.ok(),
                () = expires(run_id.clone()) => {
                    // A submission may have taken the sender since the last poll.
                    match expire() {
                        Ok(_) => rx.await.ok(),
                        Err(error) => {
                            log::error!("Cannot expire preparation for {id}: {error}");
                            None
                        }
                    }
                },
            }
        };
        let fishing = maapetit_account::track_fishing_run(run.id());
        let result = match prepared {
            Some(prepared) => {
                maapetit_core::integrity::trigger_fast_recheck_async(
                    runner.events.clone(),
                    maa::is_update_installing(&runner.maa),
                );
                let result =
                    maa::TaskGroup::submit(permit, runner.events.clone(), prepared.request).await;
                let _ = prepared.reply.send(
                    result
                        .as_ref()
                        .map(|group| group.ids().to_vec())
                        .map_err(Clone::clone),
                );
                result.map_err(|e| start_error(&id, &stop, e))
            }
            None => {
                drop(permit);
                Err(start_error(&id, &stop, "Preparation interrupted".into()))
            }
        };
        runner.report(&id, run, result, fishing).await;
    });
    started.await.map_err(|_| "启动准备中断".to_string())?
}

/// The host owns completion even after logout.
pub async fn start_interactive(
    plan: RunPlan,
    config: &Arc<AppConfigState>,
    events: Arc<EventBus>,
    maa: &Arc<MaaState>,
    run_id: Option<String>,
) -> Result<Vec<i64>, String> {
    let run = match run_id {
        Some(run) => run,
        None => begin_manual(config, events, maa, plan.0.instance_id.clone()).await?,
    };
    let (reply, accepted) = tokio::sync::oneshot::channel();
    maa.submit_prepared(
        &run,
        maa::Prepared {
            request: plan.0,
            reply,
        },
    )?;
    accepted.await.map_err(|_| "启动任务中断".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_exploration_restart_stops_are_silent() {
        use maa::StopReason::{ExplorationRestart, User};
        assert!(!should_notify(Outcome::Stopped, Some(ExplorationRestart)));
        assert!(should_notify(Outcome::Stopped, Some(User)));
        assert!(should_notify(Outcome::Failed, Some(ExplorationRestart)));
        assert!(should_notify(Outcome::Rejected, None));
    }

    use serde_json::json;
    #[tokio::test(start_paused = true)]
    async fn inland_progress_uses_its_own_deadline_and_never_bursts_after_sleep() {
        use FishingMode::{Coastal, InlandLake};
        let interval = Duration::from_secs(60);
        let mut timer = None;
        assert!(ProgressTimer::tick(&mut timer, "a", Some(1), Coastal, interval).is_none());
        tokio::time::advance(interval).await;
        assert!(ProgressTimer::tick(&mut timer, "b", Some(2), InlandLake, interval).is_none());
        tokio::time::advance(interval).await;
        assert!(ProgressTimer::tick(&mut timer, "b", Some(3), InlandLake, interval).is_none());
        tokio::time::advance(interval).await;
        let due = ProgressTimer::tick(&mut timer, "b", Some(3), InlandLake, interval).unwrap();
        assert_eq!(due.0, InlandLake);
        tokio::time::advance(interval * 10).await;
        assert_eq!(
            ProgressTimer::tick(&mut timer, "b", Some(3), InlandLake, interval),
            Some(due)
        );
        assert!(ProgressTimer::tick(&mut timer, "b", Some(3), InlandLake, interval).is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn bazaar_progress_runs_once_before_minute_35_and_restarts_with_the_native_task() {
        let interval = Duration::from_secs(30 * 60);
        let mut timer = None;
        let mut tick = |id| {
            ProgressTimer::tick(
                &mut timer,
                "bazaar",
                Some(id),
                FishingMode::BazaarBridge,
                interval,
            )
        };
        assert!(tick(7).is_none());
        tokio::time::advance(Duration::from_secs(29 * 60)).await;
        assert!(tick(7).is_none());
        tokio::time::advance(Duration::from_secs(60)).await;
        assert_eq!(tick(7).unwrap().0, FishingMode::BazaarBridge);
        tokio::time::advance(Duration::from_secs(5 * 60)).await;
        assert!(tick(7).is_none());
        assert!(tick(8).is_none());
        tokio::time::advance(interval).await;
        assert_eq!(tick(8).unwrap().0, FishingMode::BazaarBridge);
    }

    #[tokio::test]
    async fn preparation_history_distinguishes_cancellation_from_failure() {
        use maa::StopReason::*;
        for (reason, expected) in [
            (User, Outcome::Stopped),
            (PreparationCancelled, Outcome::Stopped),
            (PreparationFailed, Outcome::Rejected),
            (Expired, Outcome::Rejected),
        ] {
            let dir =
                std::env::temp_dir().join(format!("maapetit-manual-{}", uuid::Uuid::new_v4()));
            let config = Arc::new(AppConfigState::open(&dir, &dir));
            let state = Arc::new(MaaState::default());
            let events = Arc::new(EventBus::new(8));
            let run =
                begin_manual_until(&config, events, &state, "i".into(), move |_| async move {
                    if reason != Expired {
                        std::future::pending::<()>().await;
                    }
                })
                .await
                .unwrap();
            if reason != Expired {
                assert_eq!(
                    maa::request_stop(&state, "i", &run, reason).unwrap(),
                    maa::StopOutcome::Requested
                );
            }
            state.runs.close();
            tokio::time::timeout(Duration::from_secs(5), state.runs.wait())
                .await
                .unwrap();
            let records = crate::history::records(&dir).unwrap();
            assert_eq!(records.len(), 1);
            assert_eq!(records[0].outcome, expected);
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[tokio::test]
    async fn every_claim_in_a_large_minute_reaches_admission() {
        use chrono::{Datelike, Local};
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let config = Arc::new(AppConfigState::open(&dir, &dir));
        let now = Local::now();
        let next = now + chrono::TimeDelta::minutes(1);
        let policy = json!({"enabled":true,"name":"batch",
            "weekdays":[now.weekday().num_days_from_sunday(),next.weekday().num_days_from_sunday()],
            "times":[now.format("%H:%M").to_string(),next.format("%H:%M").to_string()]});
        let instances: Vec<_> = (0..65)
            .map(|id| json!({"id":id.to_string(),"schedulePolicies":[policy]}))
            .collect();
        config
            .commit(
                0,
                json!({"version":"1.0","settings":{},"instances":instances}),
            )
            .unwrap();
        let maa = Arc::new(MaaState::default());
        let events = Arc::new(EventBus::new(8));
        let active = Run::new("manual", Trigger::Manual).active(None);
        let permit = maa::Reservation::acquire(&maa, "manual", active, &events).unwrap();
        let clock = unattended(config, Arc::clone(&maa), events, None, || {});
        tokio::pin!(clock);
        // Poll the first minute once, without racing the next wall-clock tick.
        tokio::select! {
            biased;
            () = &mut clock => panic!("clock stopped"),
            () = std::future::ready(()) => {}
        }
        maa.runs.close();
        maa.runs.wait().await;
        drop(permit);
        let records = crate::history::records(&dir).unwrap();
        assert_eq!(records.len(), 65);
        assert!(records.iter().all(|r| r.outcome == Outcome::Skipped));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn scheduled_work_skips_manual_runs_and_updates_but_reports_plan_errors() {
        let dir = std::env::temp_dir().join(format!("maapetit-admission-{}", uuid::Uuid::new_v4()));
        let runner = Arc::new(Runner {
            maa: Arc::default(),
            events: Arc::new(EventBus::new(8)),
            config: Arc::new(AppConfigState::open(&dir, &dir)),
        });
        let active = Run::new("manual", Trigger::Manual).active(None);
        let permit =
            maa::Reservation::acquire(&runner.maa, "manual", active, &runner.events).unwrap();
        for id in ["manual", "other"] {
            runner
                .dispatch(id.into(), Trigger::Schedule, None)
                .await
                .unwrap();
        }
        drop(permit);
        assert!(maa::try_begin_update_install(&runner.maa).unwrap());
        runner
            .dispatch("other".into(), Trigger::Startup, None)
            .await
            .unwrap();
        maa::end_update_install(&runner.maa).unwrap();
        runner
            .dispatch("missing".into(), Trigger::Schedule, None)
            .await
            .unwrap();
        let outcomes: Vec<_> = crate::history::records(&dir)
            .unwrap()
            .into_iter()
            .map(|r| r.outcome)
            .collect();
        assert_eq!(
            outcomes,
            [
                Outcome::Rejected,
                Outcome::Skipped,
                Outcome::Skipped,
                Outcome::Skipped
            ]
        );
        assert!(maa::try_begin_update_install(&runner.maa).unwrap());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
