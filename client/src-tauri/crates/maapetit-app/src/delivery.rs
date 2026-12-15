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
    pub(super) fn progress(mode: FishingMode, start: i64, run: &crate::history::Run) -> Self {
        Self {
            start,
            end: chrono::Utc::now().timestamp_millis(),
            trigger: run.trigger,
            weixin: run.weixin.clone(),
            result: Report::Progress(mode),
            passed: 0,
            expected: 0,
            failed: Box::default(),
        }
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
        if delivery["includeFishingStats"] != false {
            if let Ok(stats) = maapetit_account::get_fishing_stats(None).await {
                if let Some((casts, catches)) = fishing(
                    &stats,
                    self.start,
                    self.end,
                    match self.result {
                        Report::Progress(mode) => Some(mode),
                        Report::Final(_) => None,
                    },
                ) {
                    body.push_str(&format!(
                        "\n{} {casts} · {} {catches}",
                        label("抛竿", "Casts"),
                        label("渔获", "Catches")
                    ));
                }
            }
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

/// The journal records seconds. An overlapped session may span midnight.
fn fishing(
    stats: &Value,
    start: i64,
    end: i64,
    progress: Option<FishingMode>,
) -> Option<(u64, u64)> {
    let parse = |v: &Value| {
        chrono::DateTime::parse_from_rfc3339(v.as_str()?)
            .ok()
            .map(|d| d.timestamp_millis())
    };
    let mut totals = None;
    for day in stats["stats"]["days"].as_object()?.values() {
        for session in items(&day["sessions"]) {
            if (session["status"] == "running") != progress.is_some()
                || progress.is_some_and(|mode| session["mode"] != mode.journal())
            {
                continue;
            }
            let Some(first) = parse(&session["started_at"]) else {
                continue;
            };
            let last = parse(&session["ended_at"])
                .or_else(|| parse(&session["updated_at"]))
                .unwrap_or(first);
            if first > end || last < start.div_euclid(1000) * 1000 {
                continue;
            }
            let (casts, catches) = totals.get_or_insert((0u64, 0u64));
            *casts = casts.checked_add(session["casts"].as_u64()?)?;
            *catches = catches.checked_add(session["catches"].as_u64()?)?;
        }
    }
    totals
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

    #[test]
    fn journal_separates_progress_from_completion_and_skips_old_sessions() {
        let stats = json!({"stats":{"days":{"day":{"sessions":[
            {"started_at":"1970-01-01T00:00:01Z","casts":99,"catches":10},
            {"started_at":"1970-01-01T00:00:02Z","casts":2,"catches":1},
            {"started_at":"1970-01-01T00:00:03Z","casts":4,"catches":3,"mode":"coastal","status":"running"},
            {"started_at":"1970-01-01T00:00:03Z","casts":8,"catches":5,"mode":"inland_lake","status":"running"}
        ]}}}});
        let mut task = json!({"taskName":"fishing_inland_lake","optionValues":{
            "InlandLakeFishing_IntervalNotify":{"value":true},
            "InlandLakeFishing_IntervalMinutes":{"values":{"minutes":"12"}}
        }});
        let (mode, interval) = FishingMode::interval(&task).unwrap();
        assert_eq!(interval.as_secs(), 720);
        assert_eq!(fishing(&stats, 2999, 3500, Some(mode)), Some((8, 5)));
        task["optionValues"]["InlandLakeFishing_IntervalNotify"]["value"] = json!(false);
        assert!(FishingMode::interval(&task).is_none());
        assert_eq!(fishing(&stats, 2999, 3500, None), Some((2, 1)));
        assert_eq!(
            fishing(&stats, 2999, 3500, Some(FishingMode::Coastal)),
            Some((4, 3))
        );
    }
}
