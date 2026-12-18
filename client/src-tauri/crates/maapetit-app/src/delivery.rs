//! Final reports are built from native task statuses, never from callback arrival order.
use crate::{
    automatic_targets::{notification, receipt_weixin_id, Plan},
    delivery_history::{self, Source},
    history::{Outcome, Record, Trigger},
    report::{ReportOutcome, RunReport},
};
use maapetit_config::AppConfigState;
use maapetit_maa::TaskStatus;
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum FishingMode {
    Coastal,
    InlandLake,
}

impl FishingMode {
    pub(super) fn interval(task: &Value) -> Option<(Self, std::time::Duration)> {
        let (mode, toggle, interval) = match task["taskName"].as_str()? {
            "fishing_coastal" => (
                Self::Coastal,
                "CoastalFishing_IntervalNotify",
                "CoastalFishing_IntervalMinutes",
            ),
            "fishing_inland_lake" => (
                Self::InlandLake,
                "InlandLakeFishing_IntervalNotify",
                "InlandLakeFishing_IntervalMinutes",
            ),
            _ => return None,
        };
        let options = &task["optionValues"];
        if options[toggle]["value"] != true {
            return None;
        }
        let minutes = options[interval]["values"]["minutes"]
            .as_str()
            .unwrap_or("30")
            .parse::<u64>()
            .ok()?;
        (1..=9999)
            .contains(&minutes)
            .then(|| (mode, std::time::Duration::from_secs(60 * minutes)))
    }

    fn journal(self) -> &'static str {
        match self {
            Self::Coastal => "coastal",
            Self::InlandLake => "inland_lake",
        }
    }
}

struct FishingEvidence {
    run: String,
    tasks: Vec<i64>,
}

#[derive(Clone, Copy)]
enum Report {
    Final(Outcome),
    Progress(FishingMode),
}

/// No paths, arguments, arbitrary user labels, or raw native errors in outbound reports.
pub(super) struct Summary {
    report: Option<RunReport>,
    result: Report,
    trigger: Trigger,
    run_id: Option<uuid::Uuid>,
    fishing: Option<FishingEvidence>,
}

impl From<&Record> for Summary {
    fn from(record: &Record) -> Self {
        let outcome = match record.outcome {
            Outcome::Completed => Some(ReportOutcome::Completed),
            Outcome::Failed => Some(ReportOutcome::Failed),
            Outcome::Stopped => Some(ReportOutcome::Stopped),
            Outcome::Rejected => Some(ReportOutcome::Rejected),
            Outcome::Skipped => None,
        };
        let report = outcome.map(|outcome| {
            let mut succeeded = Vec::new();
            let mut failed = Vec::new();
            for (index, (_, status)) in record.tasks.iter().enumerate() {
                match status {
                    TaskStatus::Succeeded => succeeded.push(index + 1),
                    TaskStatus::Failed => failed.push(index + 1),
                    _ => (),
                }
            }
            RunReport::new(
                outcome,
                record.run.trigger,
                record.run.started_at,
                record.finished_at,
            )
            .with_jobs(record.expected, succeeded, failed)
        });
        Self {
            report,
            result: Report::Final(record.outcome),
            trigger: record.run.trigger,
            run_id: uuid::Uuid::parse_str(record.run.id()).ok(),
            fishing: None,
        }
    }
}

impl Summary {
    /// A progress timer belongs to one running fishing task.
    pub(super) fn progress(
        mode: FishingMode,
        start: i64,
        run: &crate::history::Run,
        task: Option<i64>,
    ) -> Self {
        Self {
            report: Some(RunReport::new(
                match mode {
                    FishingMode::Coastal => ReportOutcome::Coastal,
                    FishingMode::InlandLake => ReportOutcome::InlandLake,
                },
                run.trigger,
                start,
                chrono::Utc::now().timestamp_millis(),
            )),
            result: Report::Progress(mode),
            trigger: run.trigger,
            run_id: uuid::Uuid::parse_str(run.id()).ok(),
            fishing: task.map(|task| FishingEvidence {
                run: run.id().into(),
                tasks: vec![task],
            }),
        }
    }

    pub(super) fn final_fishing(&mut self, record: &Record, group: &maapetit_maa::TaskGroup) {
        if group.expected() != group.ids().len() {
            return;
        }
        let tasks = group.ids_for_entries(&[
            "MaaPetit_CoastalFishing",
            "MaaPetit_InlandLakeFishing",
            "MaaPetit_BazaarBridgeFishing",
        ]);
        self.fishing = tasks
            .filter(|tasks| !tasks.is_empty())
            .map(|tasks| FishingEvidence {
                run: record.run.id().into(),
                tasks,
            });
    }

    async fn fishing_stats(
        &self,
        root: &std::path::Path,
        delivery: &Value,
    ) -> Option<maapetit_account::FishingReportStats> {
        if delivery["includeFishingStats"] == false {
            return None;
        }
        let evidence = self.fishing.as_ref()?;
        let mode = match self.result {
            Report::Progress(mode) => Some(mode.journal()),
            Report::Final(_) => None,
        };
        maapetit_account::fishing_report_stats(root, &evidence.run, &evidence.tasks, mode).await
    }

    pub(super) fn plan(&self, config: &AppConfigState) -> Option<Plan> {
        self.report.as_ref()?;
        Plan::capture(config, &config.snapshot(), self.preference())
    }

    fn preference(&self) -> Option<&'static str> {
        match self.result {
            Report::Progress(_) => None,
            Report::Final(outcome) => Some(outcome.preference()),
        }
    }

    fn source(&self) -> Source {
        match self.result {
            Report::Final(Outcome::Completed) => Source::Completed,
            Report::Final(Outcome::Stopped) => Source::Stopped,
            Report::Final(Outcome::Rejected) if matches!(self.trigger, Trigger::Schedule | Trigger::Startup) => Source::StartFailed,
            Report::Final(_) => Source::Failed,
            Report::Progress(_) => Source::FishingProgress,
        }
    }

    pub(super) async fn send(self, config: &AppConfigState, plan: Plan) {
        self.send_using(config, plan, Self::fishing_stats).await;
    }

    async fn send_using(
        self,
        config: &AppConfigState,
        plan: Plan,
        load: impl AsyncFnOnce(
            &Self,
            &std::path::Path,
            &Value,
        ) -> Option<maapetit_account::FishingReportStats>,
    ) {
        let Some(report) = self.report.as_ref() else {
            return;
        };
        let recipients = plan.recipients();
        delivery_history::track(
            config,
            uuid::Uuid::new_v4(),
            self.source(),
            self.run_id,
            recipients.iter().map(|target| target.identity()),
            async {
                let snapshot = config.snapshot();
                let stats = load(&self, config.data(), &notification(&snapshot)["delivery"]).await;
                let current = config.snapshot();
                let settings = &current.value["settings"];
                let delivery = &notification(&current)["delivery"];
                let targets = plan.resolve(config, &current);
                if targets.is_empty() {
                    return Vec::new();
                }
                let (title, body, qq_markdown) = report.render_delivery(
                    &chrono::Local,
                    settings["language"].as_str(),
                    delivery["detailLevel"] != "compact",
                    delivery["includeFishingStats"] != false,
                    stats.as_ref(),
                    targets.iter().any(uses_qq_markdown),
                );
                dispatch(targets, title, body, qq_markdown).await
            },
        ).await;
    }
}

fn uses_qq_markdown(target: &maapetit_notification::NotificationConfig) -> bool {
    target.kind == "qqBot" && target.format.as_deref() == Some("markdown")
}

pub(super) async fn dispatch(
    mut channels: Vec<maapetit_notification::NotificationConfig>,
    title: String,
    body: String,
    qq_markdown: Option<String>,
) -> Vec<maapetit_notification::ChannelDeliveryResult> {
    for target in channels
        .iter_mut()
        .filter(|target| uses_qq_markdown(target))
    {
        target.qq_markdown = Some(
            qq_markdown
                .clone()
                .unwrap_or_else(|| maapetit_notification::report_markdown(&title, &body)),
        );
    }
    maapetit_notification::send_external_notifications_v2(channels, title, body)
        .await
        .into_iter()
        .map(|receipt| {
            if !receipt.accepted() {
                log::warn!(
                    "Automatic notification delivery failed for {}",
                    receipt.kind()
                );
            }
            if receipt.kind() == "clawbotLive" {
                receipt.with_recipient_id(receipt_weixin_id)
            } else {
                receipt
            }
        })
        .collect()
}

#[derive(Default)]
struct Catches(std::collections::VecDeque<(String, String)>);

impl Catches {
    fn message(
        &mut self,
        settings: &Value,
        event: maapetit_maa::AgentEventPayload,
    ) -> Option<(String, String)> {
        if event.kind != "fishing.radiant_catch" || event.data.mode != "coastal" {
            return None;
        }
        let key = (event.instance_id, event.event_id);
        if self.0.contains(&key) {
            return None;
        }
        if self.0.len() == 128 {
            self.0.pop_front();
        }
        self.0.push_back(key);
        let (title, fallback, place) = match settings["language"].as_str() {
            Some("en-US") => ("Radiant Catch", "Radiant fish", "Coastal Patrol"),
            Some("zh-TW") => ("煥彩魚獲", "煥彩魚", "海岸巡邏"),
            Some("ja-JP") => ("輝く魚獲", "輝く魚", "海岸巡回"),
            Some("ko-KR") => ("빛나는 어획", "빛나는 물고기", "해안 순찰"),
            _ => ("焕彩鱼获", "焕彩鱼", "海岸巡逻"),
        };
        // Agent text also enters Markdown and webhook templates.
        let fish = event
            .data
            .fish_name
            .as_deref()
            .map(str::trim)
            .filter(|s| {
                !s.is_empty() && s.chars().all(|c| c.is_alphanumeric() || " -·".contains(c))
            })
            .unwrap_or(fallback);
        Some((format!("✨ {title} ✨"), format!("{fish} · {place}")))
    }
}

pub(super) async fn radiant(
    config: &AppConfigState,
    events: &mut tokio::sync::broadcast::Receiver<maapetit_maa::AgentEventPayload>,
) {
    use tokio::sync::broadcast::error::RecvError;
    let mut catches = Catches::default();
    loop {
        let event = match events.recv().await {
            Ok(event) => event,
            Err(RecvError::Closed) => return,
            Err(RecvError::Lagged(count)) => {
                log::warn!("Missed {count} agent notifications");
                continue;
            }
        };
        let snapshot = config.snapshot();
        let settings = &snapshot.value["settings"];
        let Some((title, body)) = catches.message(settings, event) else {
            continue;
        };
        if let Some(plan) = Plan::capture(config, &snapshot, Some("sendOnRadiantCatch")) {
            let recipients = plan.recipients();
            let targets = plan.resolve(config, &config.snapshot());
            delivery_history::track(
                config,
                uuid::Uuid::new_v4(),
                Source::RadiantCatch,
                None,
                recipients.iter().map(|target| target.identity()),
                dispatch(targets, title, body, None),
            ).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::history::{Run, Trigger};
    use serde_json::json;

    #[tokio::test]
    async fn headless_catches_deduplicate() {
        use maapetit_maa::{AgentEventPayload, CoreEvent, EventBus, RadiantCatchData};
        let bus = EventBus::new(1);
        let mut events = bus.agent_events();
        let event = AgentEventPayload {
            v: 1,
            event_id: "catch-1".into(),
            instance_id: "one".into(),
            kind: "fishing.radiant_catch".into(),
            occurred_at: "now".into(),
            data: RadiantCatchData {
                mode: "coastal".into(),
                fish_name: Some("青鱼".into()),
                cast_index: Some(3),
            },
        };
        bus.emit(CoreEvent::AgentEvent(event.clone()));
        bus.emit(CoreEvent::FishingStatsChanged);
        let mut catches = Catches::default();
        let settings = json!({"language":"en-US"});
        assert_eq!(
            catches.message(&settings, events.try_recv().unwrap()),
            Some(("✨ Radiant Catch ✨".into(), "青鱼 · Coastal Patrol".into()))
        );
        assert!(catches.message(&settings, event).is_none());
    }

    #[tokio::test]
    async fn radiant_delivery_reaches_only_the_enabled_local_webhook() {
        use axum::{routing::post, Json, Router};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let (tx, mut rx) = tokio::sync::mpsc::channel(2);
        let router = Router::new().route(
            "/",
            post(move |Json(message): Json<Value>| async move {
                tx.send(message).await.unwrap();
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let section = json!({"delivery":{"enable":true},"configs":[
            {"type":"customWebhook","id":"disabled","enabled":false,"url":url,"body":r#"{"text":"disabled"}"#},
            {"type":"customWebhook","id":"channel","url":url,"body":r#"{"title":"{title}","text":"{content}"}"#}
        ]});
        use maapetit_maa::{AgentEventPayload, CoreEvent, EventBus, RadiantCatchData};
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let config = AppConfigState::open(&root, &root);
        config
            .commit(
                0,
                json!({
                    "version":"1.0","instances":[],
                    "settings":{"externalNotification":section},
                }),
            )
            .unwrap();
        let bus = EventBus::new(1);
        let mut events = bus.agent_events();
        bus.emit(CoreEvent::AgentEvent(AgentEventPayload {
            v: 1,
            event_id: "catch".into(),
            instance_id: "one".into(),
            kind: "fishing.radiant_catch".into(),
            occurred_at: "now".into(),
            data: RadiantCatchData {
                mode: "coastal".into(),
                fish_name: Some("青鱼".into()),
                cast_index: Some(3),
            },
        }));
        drop(bus);
        radiant(&config, &mut events).await;
        drop(config);
        std::fs::remove_dir_all(root).unwrap();
        server.abort();
        assert_eq!(
            rx.try_recv().unwrap(),
            json!({"title":"✨ 焕彩鱼获 ✨","text":"青鱼 · 海岸巡逻"})
        );
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn stopped_and_rejected_runs_use_distinct_preferences() {
        for outcome in [
            Outcome::Completed,
            Outcome::Stopped,
            Outcome::Failed,
            Outcome::Rejected,
        ] {
            let record = Run::new("one", Trigger::Manual).finish(Err(outcome));
            let report = Summary::from(&record);
            let enabled = |delivery| {
                crate::automatic_targets::allows(&json!({"delivery":delivery}), report.preference())
            };
            assert!(!enabled(json!({"enable":false})));
            assert_eq!(
                enabled(
                    json!({"enable":true,"sendWhenComplete":false,"sendWhenError":false,"sendWhenStopped":true})
                ),
                outcome == Outcome::Stopped
            );
            assert_eq!(
                enabled(json!({"enable":true,"sendWhenComplete":true,"sendWhenError":false})),
                outcome == Outcome::Completed
            );
            assert_eq!(
                enabled(json!({"enable":true,"sendWhenComplete":false,"sendWhenError":true})),
                matches!(outcome, Outcome::Failed | Outcome::Rejected)
            );
        }
    }

    #[tokio::test]
    async fn final_webhook_uses_owned_counts_and_still_sends_without_statistics() {
        use axum::{routing::post, Json, Router};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let (tx, mut rx) = tokio::sync::mpsc::channel(4);
        let router = Router::new().route(
            "/",
            post(move |Json(message): Json<Value>| async move {
                tx.send(message).await.unwrap();
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let ledger = root.join("config/fishing_stats");
        std::fs::create_dir_all(ledger.join("CN")).unwrap();
        std::fs::File::create(ledger.join("store.lock")).unwrap();
        let journal = |run, casts| {
            json!({
                "schema_version": 1,
                "days": {"today":{"sessions":[{
                    "session_id": "segment", "mode":"coastal", "status":"completed",
                    "casts":casts, "catches":1, "meta":{"maa_run_id":run,"maa_task_id":7}
                }]}}
            })
        };
        std::fs::write(
            ledger.join("default.json"),
            journal("other-run", 999).to_string(),
        )
        .unwrap();
        std::fs::write(
            ledger.join("CN/123456789.json"),
            journal("owned-run", 3).to_string(),
        )
        .unwrap();

        let config = AppConfigState::open(&root, &root);
        let record = Run::new("one", Trigger::Manual).finish(Err(Outcome::Completed));
        let mut revision = 0;
        let mut main_report = None;
        for (run, include, busy, counts) in [
            ("owned-run", true, false, Some("Casts 3 · Catches 1")),
            ("missing-run", true, false, None),
            ("owned-run", false, false, None),
            ("owned-run", true, true, None),
        ] {
            let lock = busy.then(|| {
                let lock = std::fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(ledger.join("store.lock"))
                    .unwrap();
                lock.lock().unwrap();
                lock
            });
            revision = config
                .commit(
                    revision,
                    json!({
                        "version":"1.0", "instances":[], "settings":{
                            "language":"en-US",
                            "externalNotification":{
                                "delivery":{"enable":true,"includeFishingStats":include},
                                "configs":[{"type":"customWebhook","id":"local","url":url,
                                    "body":r#"{"title":"{title}","text":"{content}"}"#}]
                            }
                        }
                    }),
                )
                .unwrap();
            let mut report = Summary::from(&record);
            report.fishing = Some(FishingEvidence {
                run: run.into(),
                tasks: vec![7],
            });
            let plan = report.plan(&config).unwrap();
            report.send(&config, plan).await;
            let message = rx.try_recv().unwrap();
            drop(lock);
            assert!(message["title"]
                .as_str()
                .unwrap()
                .ends_with(" · Manual · Completed"));
            let mut lines = message["text"].as_str().unwrap().lines();
            let main = lines.next().unwrap();
            assert!(main.contains("about"));
            assert_eq!(main, &*main_report.get_or_insert_with(|| main.to_owned()));
            let appendix: Vec<_> = lines.collect();
            assert_eq!(appendix.last(), Some(&"MaaPetit"));
            if let Some(counts) = counts {
                assert!(appendix.iter().any(|line| line.contains(counts)));
            } else {
                assert_eq!(appendix, ["MaaPetit"]);
            }
        }

        server.abort();
        assert!(rx.try_recv().is_err());
        drop(config);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn changed_receivers_and_preferences_are_rechecked_after_reading() {
        use axum::{extract::OriginalUri, routing::post, Json, Router};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let router = Router::new().fallback(post(
            move |uri: OriginalUri, Json(body): Json<Value>| async move {
                tx.send((uri.path().to_owned(), body)).unwrap();
            },
        ));
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let config = AppConfigState::open(&root, &root);
        let config_value = |swapped: bool| {
            json!({
                "version":"1.0","instances":[],"settings":{
                    "language":"en-US",
                    "externalNotification":{
                        "delivery":{"enable":true,"includeFishingStats":!swapped,"detailLevel":if swapped { "compact" } else { "detailed" }},
                        "configs":[{"type":"customWebhook","id":"stable","url":format!("{base}/stable"),
                            "body":r#"{"title":"{title}","text":"{content}"}"#},
                            {"type":"customWebhook","id":"changed","url":format!("{base}/{}", if swapped { "replacement" } else { "old" }),
                            "body":r#"{"text":"{content}"}"#}]
                    }
                }
            })
        };
        let revision = config.commit(0, config_value(false)).unwrap();
        let run = Run::new("test", Trigger::Manual);
        let summary = Summary::progress(FishingMode::InlandLake, run.started_at, &run, Some(1));
        let plan = summary.plan(&config).unwrap();
        summary
            .send_using(&config, plan, async |_, _, delivery| {
                assert_eq!(delivery["includeFishingStats"], true);
                let next = config.commit(revision, config_value(true)).unwrap();
                // Reverting the address must not resurrect the original recipient.
                let mut reverted = config_value(false);
                reverted["settings"]["externalNotification"]["delivery"]["includeFishingStats"] =
                    json!(false);
                config.commit(next, reverted).unwrap();
                None
            })
            .await;
        let (recipient, message) = rx.try_recv().unwrap();
        assert_eq!(recipient, "/stable");
        let body = message["text"].as_str().unwrap();
        assert!(!body.contains("temporarily unavailable"));
        assert!(rx.try_recv().is_err());
        server.abort();
        drop(config);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn missing_evidence_and_disabled_statistics_leave_the_report_enabled() {
        let record = Run::new("one", Trigger::Manual).finish(Err(Outcome::Completed));
        let mut report = Summary::from(&record);
        let delivery = json!({"enable":true});
        assert!(report
            .fishing_stats(std::path::Path::new(""), &delivery)
            .await
            .is_none());
        report.fishing = Some(FishingEvidence {
            run: "test".into(),
            tasks: vec![41],
        });
        let delivery = json!({"enable":true,"includeFishingStats":false});
        assert!(report
            .fishing_stats(std::path::Path::new(""), &delivery)
            .await
            .is_none());
    }
}
