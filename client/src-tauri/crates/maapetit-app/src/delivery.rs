//! Final reports are built from native task statuses, never from callback arrival order.
use crate::{
    history::{Outcome, Record, Trigger},
    options::items,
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
    start: i64,
    end: i64,
    trigger: Trigger,
    result: Report,
    fishing: Option<FishingEvidence>,
    passed: usize,
    expected: usize,
    failed: Box<[usize]>,
}

impl From<&Record> for Summary {
    fn from(record: &Record) -> Self {
        let failed = record
            .tasks
            .iter()
            .enumerate()
            .filter_map(|(index, (_, status))| {
                matches!(status, TaskStatus::Failed).then_some(index + 1)
            })
            .collect();
        Self {
            weixin: record.run.weixin.clone(),
            start: record.run.started_at,
            end: record.finished_at,
            trigger: record.run.trigger,
            result: Report::Final(record.outcome),
            fishing: None,
            passed: record
                .tasks
                .iter()
                .filter(|(_, s)| matches!(s, TaskStatus::Succeeded))
                .count(),
            expected: record.expected,
            failed,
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
            start,
            end: chrono::Utc::now().timestamp_millis(),
            trigger: run.trigger,
            weixin: run.weixin.clone(),
            result: Report::Progress(mode),
            fishing: task.map(|task| FishingEvidence {
                run: run.id().into(),
                tasks: vec![task],
            }),
            passed: 0,
            expected: 0,
            failed: Box::default(),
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

    async fn fishing_totals(&self, root: &std::path::Path, delivery: &Value) -> Option<(u64, u64)> {
        if delivery["includeFishingStats"] == false {
            return None;
        }
        let evidence = self.fishing.as_ref()?;
        let mode = match self.result {
            Report::Progress(mode) => Some(mode.journal()),
            Report::Final(_) => None,
        };
        maapetit_account::fishing_report_totals(root, &evidence.run, &evidence.tasks, mode).await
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

    /// Use only trusted fixed labels and numeric data, including in QQ Markdown.
    pub(super) async fn send(self, config: &AppConfigState) {
        let snapshot = config.snapshot();
        let settings = &snapshot.value["settings"];
        let notification = &settings["externalNotification"];
        let delivery = &notification["delivery"];
        if !self.enabled(delivery)
            || (self.weixin.is_none() && items(&notification["configs"]).is_empty())
        {
            return;
        }
        let zh = matches!(
            settings["language"].as_str(),
            None | Some("system" | "zh-CN" | "zh-TW")
        );
        let label = |cn: &'static str, en: &'static str| if zh { cn } else { en };
        let status = match self.result {
            Report::Final(Outcome::Completed) => label("运行完成", "Completed"),
            Report::Final(Outcome::Failed) => label("任务失败", "Failed"),
            Report::Final(Outcome::Stopped) => label("已停止", "Stopped"),
            Report::Final(Outcome::Rejected) => label("启动失败", "Start failed"),
            Report::Final(Outcome::Skipped) => return,
            Report::Progress(FishingMode::InlandLake) => {
                label("鱼塘钓鱼进度", "Inland lake fishing progress")
            }
            Report::Progress(FishingMode::Coastal) => {
                label("海岸巡逻进度", "Coastal fishing progress")
            }
        };
        let source = match self.trigger {
            Trigger::Manual => label("手动", "Manual"),
            Trigger::Schedule => label("定时", "Scheduled"),
            Trigger::Startup => label("自启动", "Startup"),
        };
        let title = format!("MaaPetit · {source} · {status}");
        let seconds = (self.end - self.start).max(0) / 1000;
        let mut body = format!("{} {seconds}s", label("用时", "Duration"));
        if self.expected > 0 {
            body.push_str(&format!(
                " · {} {}/{}",
                label("成功", "Succeeded"),
                self.passed,
                self.expected
            ));
        }
        if delivery["detailLevel"] != "compact" && !self.failed.is_empty() {
            body.push_str(&format!(
                "\n{} {:?}",
                label("失败任务序号", "Failed jobs"),
                self.failed
            ));
        }
        if let Some((casts, catches)) = self.fishing_totals(config.data(), delivery).await {
            body.push_str(&format!(
                "\n{} {casts} · {} {catches}",
                label("抛竿", "Casts"),
                label("渔获", "Catches")
            ));
        }
        send(
            notification,
            config.loaded_project_name(),
            self.weixin,
            title,
            body,
        )
        .await;
    }
}

async fn send(
    notification: &Value,
    project: Option<&str>,
    weixin: Option<String>,
    title: String,
    body: String,
) {
    let channels = items(&notification["configs"])
        .iter()
        .filter_map(|item| {
            let mut target = channel(item, project)?;
            if target.kind == "clawbotLive" {
                return None;
            }
            if target.kind == "qqBot" && target.format.as_deref() == Some("markdown") {
                target.qq_markdown = Some(format!("**{title}**\n\n{body}"));
            }
            Some(target)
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
    use crate::history::Run;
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
        assert!(channel(
            &json!({"id":"b","type":"qqBot","appSecret":"enc:v1:!!"}),
            None
        )
        .is_none());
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
            report.weixin = None;
            report.fishing = Some(FishingEvidence {
                run: run.into(),
                tasks: vec![7],
            });
            report.send(&config).await;
            let message = rx.try_recv().unwrap();
            drop(lock);
            assert_eq!(message["title"], "MaaPetit · Manual · Completed");
            let mut lines = message["text"].as_str().unwrap().lines();
            let main = lines.next().unwrap();
            assert!(main.starts_with("Duration "));
            assert_eq!(main, &*main_report.get_or_insert_with(|| main.to_owned()));
            assert_eq!(lines.next(), counts);
            assert!(lines.next().is_none());
        }

        server.abort();
        assert!(rx.try_recv().is_err());
        drop(config);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn missing_evidence_and_disabled_statistics_leave_the_report_enabled() {
        let record = Run::new("one", Trigger::Manual).finish(Err(Outcome::Completed));
        let mut report = Summary::from(&record);
        let delivery = json!({"enable":true});
        assert!(report.enabled(&delivery));
        assert_eq!(
            report
                .fishing_totals(std::path::Path::new(""), &delivery)
                .await,
            None
        );
        report.fishing = Some(FishingEvidence {
            run: "test".into(),
            tasks: vec![41],
        });
        let delivery = json!({"enable":true,"includeFishingStats":false});
        assert!(report.enabled(&delivery));
        assert_eq!(
            report
                .fishing_totals(std::path::Path::new(""), &delivery)
                .await,
            None
        );
    }
}
