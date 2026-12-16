//! Final reports are built from native task statuses, never from callback arrival order.
use crate::{
    history::{Outcome, Record},
    options::items,
    report::{ReportOutcome, RunReport},
};
use maapetit_config::AppConfigState;
use maapetit_maa::TaskStatus;
use serde_json::Value;

/// Read the existing desktop notification format without exposing its fields to browsers.
fn channel(
    value: &Value,
    project: Option<&str>,
) -> Option<maapetit_notification::NotificationConfig> {
    if value["enabled"] == false {
        return None;
    }
    let opened = maapetit_config::notification(project.unwrap_or_default(), value).ok()?;
    serde_json::from_value(opened).ok()
}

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
    weixin: Option<String>,
    report: Option<RunReport>,
    result: Report,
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
            weixin: record.run.weixin.clone(),
            report,
            result: Report::Final(record.outcome),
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
            weixin: run.weixin.clone(),
            result: Report::Progress(mode),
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

    fn enabled(&self, delivery: &Value) -> bool {
        delivery["enable"] == true
            && match self.result {
                Report::Progress(_) => true,
                Report::Final(outcome) => delivery[outcome.preference()]
                    .as_bool()
                    .unwrap_or(!matches!(outcome, Outcome::Stopped)),
            }
    }

    pub(super) async fn send(self, config: &AppConfigState) {
        self.send_using(config, Self::fishing_stats).await;
    }

    async fn send_using(
        self,
        config: &AppConfigState,
        load: impl AsyncFnOnce(
            &Self,
            &std::path::Path,
            &Value,
        ) -> Option<maapetit_account::FishingReportStats>,
    ) {
        let Some(report) = self.report.as_ref() else {
            return;
        };
        let snapshot = config.snapshot();
        let notification = &snapshot.value["settings"]["externalNotification"];
        let delivery = &notification["delivery"];
        let project = config.loaded_project_name();
        let weixin = current_weixin(self.weixin.as_ref());
        let original = eligible_targets(notification, project);
        if !self.enabled(delivery) || (weixin.is_none() && original.is_empty()) {
            return;
        }
        let stats = load(&self, config.data(), delivery).await;

        let current = config.snapshot();
        let settings = &current.value["settings"];
        let notification = &settings["externalNotification"];
        let delivery = &notification["delivery"];
        if !self.enabled(delivery) || config.loaded_project_name() != project {
            return;
        }
        let targets = eligible_targets(notification, project)
            .into_iter()
            .filter(|target| original.contains(target))
            .collect::<Vec<_>>();
        let (title, body, qq_markdown) = report.render_delivery(
            &chrono::Local,
            settings["language"].as_str(),
            delivery["detailLevel"] != "compact",
            delivery["includeFishingStats"] != false,
            stats.as_ref(),
            targets.iter().any(uses_qq_markdown),
        );
        dispatch(
            targets.into_iter(),
            current_weixin(weixin.as_ref()),
            title,
            body,
            qq_markdown,
        )
        .await;
    }
}

fn current_weixin(original: Option<&String>) -> Option<String> {
    maapetit_notification::weixin::automatic_recipient().filter(|id| Some(id) == original)
}

fn eligible_targets(
    notification: &Value,
    project: Option<&str>,
) -> Vec<maapetit_notification::NotificationConfig> {
    items(&notification["configs"])
        .iter()
        .filter_map(|raw| {
            let target = channel(raw, project)?;
            let present = |value: Option<&str>| value.is_some_and(|value| !value.trim().is_empty());
            let valid = match target.kind.as_str() {
                "customWebhook" => present(target.url.as_deref()),
                "qqBot" => {
                    present(target.app_id.as_deref())
                        && present(target.app_secret.as_deref())
                        && present(target.user_openid.as_deref())
                }
                _ => false,
            };
            valid.then_some(target)
        })
        .collect()
}

async fn send(
    notification: &Value,
    project: Option<&str>,
    weixin: Option<String>,
    title: String,
    body: String,
) {
    dispatch(
        items(&notification["configs"])
            .iter()
            .filter_map(|item| channel(item, project))
            .filter(|target| target.kind != "clawbotLive"),
        weixin,
        title,
        body,
        None,
    )
    .await;
}

fn uses_qq_markdown(target: &maapetit_notification::NotificationConfig) -> bool {
    target.kind == "qqBot" && target.format.as_deref() == Some("markdown")
}

async fn dispatch(
    targets: impl Iterator<Item = maapetit_notification::NotificationConfig>,
    weixin: Option<String>,
    title: String,
    body: String,
    qq_markdown: Option<String>,
) {
    let channels = targets
        .map(|mut target| {
            if uses_qq_markdown(&target) {
                target.qq_markdown = Some(
                    qq_markdown
                        .clone()
                        .unwrap_or_else(|| maapetit_notification::report_markdown(&title, &body)),
                );
            }
            target
        })
        .chain(weixin.and_then(|id| {
            serde_json::from_value(serde_json::json!({"type":"clawbotLive", "id":id})).ok()
        }))
        .collect();
    for receipt in maapetit_notification::send_external_notifications(channels, title, body).await {
        if !receipt.success {
            log::warn!("Run report delivery failed for {}", receipt.kind);
        }
    }
}

#[derive(Default)]
struct Catches(std::collections::VecDeque<(String, String)>);

impl Catches {
    fn message(
        &mut self,
        settings: &Value,
        event: maapetit_maa::AgentEventPayload,
    ) -> Option<(String, String)> {
        let delivery = &settings["externalNotification"]["delivery"];
        if event.kind != "fishing.radiant_catch"
            || event.data.mode != "coastal"
            || delivery["enable"] != true
            || delivery["sendOnRadiantCatch"] == false
        {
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
        if let Some((title, body)) = catches.message(settings, event) {
            send(
                &settings["externalNotification"],
                config.loaded_project_name(),
                maapetit_notification::weixin::automatic_recipient(),
                title,
                body,
            )
            .await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::history::{Run, Trigger};
    use serde_json::json;

    #[tokio::test]
    async fn headless_catches_use_channel_preferences_and_deduplicate() {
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
        let mut settings =
            json!({"language":"en-US","externalNotification":{"delivery":{"enable":false}}});
        assert!(catches.message(&settings, event.clone()).is_none());
        settings["externalNotification"]["delivery"] =
            json!({"enable":true,"sendOnRadiantCatch":false});
        assert!(catches.message(&settings, event.clone()).is_none());
        settings["externalNotification"]["delivery"] = json!({"enable":true});
        assert_eq!(
            catches.message(&settings, events.try_recv().unwrap()),
            Some(("✨ Radiant Catch ✨".into(), "青鱼 · Coastal Patrol".into()))
        );
        assert!(catches.message(&settings, event).is_none());
    }

    #[tokio::test]
    async fn radiant_delivery_reaches_only_the_enabled_local_webhook() {
        use axum::{Json, Router, routing::post};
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
        let notification = json!({"configs":[
            {"type":"customWebhook","id":"disabled","enabled":false,"url":url,"body":r#"{"text":"disabled"}"#},
            {"type":"customWebhook","id":"channel","url":url,"body":r#"{"title":"{title}","text":"{content}"}"#}
        ]});
        send(
            &notification,
            None,
            None,
            "✨ 焕彩鱼获 ✨".into(),
            "青鱼 · 海岸巡逻".into(),
        )
        .await;
        server.abort();
        assert_eq!(
            rx.try_recv().unwrap(),
            json!({"title":"✨ 焕彩鱼获 ✨","text":"青鱼 · 海岸巡逻"})
        );
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn persisted_webhook_fields_are_decoded_before_dispatch() {
        let mut raw = json!({"id":"a","type":"customWebhook","url":"enc:v1:JSwhXT11e2YjMSIsJCUqYEQjFwA8DBA="});
        assert_eq!(
            channel(&raw, Some("MaaPetit")).unwrap().url.as_deref(),
            Some("https://example.invalid")
        );
        raw["enabled"] = json!(false);
        assert!(channel(&raw, Some("MaaPetit")).is_none());
        assert!(
            channel(
                &json!({"id":"b","type":"qqBot","appSecret":"enc:v1:!!"}),
                None
            )
            .is_none()
        );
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
            assert!(!report.enabled(&json!({"enable":false})));
            assert_eq!(report.enabled(&json!({"enable":true,"sendWhenComplete":false,"sendWhenError":false,"sendWhenStopped":true})),outcome==Outcome::Stopped);
            assert_eq!(
                report
                    .enabled(&json!({"enable":true,"sendWhenComplete":true,"sendWhenError":false})),
                outcome == Outcome::Completed
            );
            assert_eq!(
                report
                    .enabled(&json!({"enable":true,"sendWhenComplete":false,"sendWhenError":true})),
                matches!(outcome, Outcome::Failed | Outcome::Rejected)
            );
        }
    }

    #[tokio::test]
    async fn final_webhook_uses_owned_counts_and_still_sends_without_statistics() {
        use axum::{Json, Router, routing::post};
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
            report.weixin = None;
            report.fishing = Some(FishingEvidence {
                run: run.into(),
                tasks: vec![7],
            });
            report.send(&config).await;
            let message = rx.try_recv().unwrap();
            drop(lock);
            assert!(
                message["title"]
                    .as_str()
                    .unwrap()
                    .ends_with(" · Manual · Completed")
            );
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
        use axum::{Json, Router, extract::OriginalUri, routing::post};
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
        let mut run = Run::new("test", Trigger::Manual);
        run.weixin = None;
        let summary = Summary::progress(FishingMode::InlandLake, run.started_at, &run, Some(1));
        summary
            .send_using(&config, async |_, _, delivery| {
                assert_eq!(delivery["includeFishingStats"], true);
                config.commit(revision, config_value(true)).unwrap();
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
        assert!(report.enabled(&delivery));
        assert!(
            report
                .fishing_stats(std::path::Path::new(""), &delivery)
                .await
                .is_none()
        );
        report.fishing = Some(FishingEvidence {
            run: "test".into(),
            tasks: vec![41],
        });
        let delivery = json!({"enable":true,"includeFishingStats":false});
        assert!(report.enabled(&delivery));
        assert!(
            report
                .fishing_stats(std::path::Path::new(""), &delivery)
                .await
                .is_none()
        );
    }
}
