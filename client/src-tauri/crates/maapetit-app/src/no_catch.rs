use super::{
    automatic_targets::Plan,
    delivery::dispatch,
    delivery_history::{self, Source},
};
use maapetit_config::AppConfigState;
use maapetit_maa::{FishingScene, NoCatch, TaskGroup};
use std::{collections::HashMap, sync::Arc};
use uuid::Uuid;

struct TaskPreference {
    instance: String,
    key: String,
    scene: FishingScene,
}

impl TaskPreference {
    fn enabled(&self, data: &serde_json::Value) -> bool {
        use serde_json::Value;
        fn unique<'a>(list: &'a Value, id: &str) -> Option<&'a Value> {
            let mut matches = super::options::items(list).iter().filter(|v| v["id"] == id);
            let first = matches.next()?;
            matches.next().is_none().then_some(first)
        }
        let Some(instance) = unique(&data["instances"], &self.instance) else {
            return false;
        };
        let Some(task) = unique(&instance["tasks"], &self.key) else {
            return false;
        };
        let name = match self.scene {
            FishingScene::Coast => "fishing_coastal",
            FishingScene::Pond => "fishing_inland_lake",
            FishingScene::Bazaar => "fishing_bazaar_bridge",
        };
        task["taskName"] == name
            && task["optionValues"]["SharedFishing_NoCatchNotify"]["value"] == true
    }
}

#[derive(Default)]
pub(super) struct Episodes(HashMap<i64, u64>);

impl Episodes {
    fn admit(&mut self, event: NoCatch) -> bool {
        let seen = self.0.entry(event.task).or_default();
        if event.cycle <= *seen {
            return false;
        }
        *seen = event.cycle;
        event.active
    }

    pub(super) fn poll(
        &mut self,
        group: &mut TaskGroup,
        config: &Arc<AppConfigState>,
        run: &str,
        instance: &str,
    ) {
        let Ok(id) = Uuid::parse_str(run) else {
            return;
        };
        let Some((event, scene, current)) = group.next_no_catch() else {
            return;
        };
        if self.admit(event) {
            let Some(key) = group.selected_task_key(event.task) else {
                return;
            };
            let task = TaskPreference {
                instance: instance.to_owned(),
                key,
                scene,
            };
            if let Some(send) = prepare(config.clone(), id, task, current) {
                tokio::spawn(send);
            }
        }
    }
}

fn message(scene: FishingScene, language: Option<&str>) -> (String, &'static str) {
    let (names, suffix, body) = match language {
        Some("en-US") => (
            ["Coastal fishing", "Pond fishing", "Bazaar bridge fishing"],
            " · No catch for 5 minutes",
            "Fishing is still running. Check your fishing spot and rod.",
        ),
        Some("vi-VN") => (
            [
                "Câu cá bờ biển",
                "Câu cá ở ao",
                "Câu cá vòng cầu Chợ Ngân hà",
            ],
            " · Không câu được cá trong 5 phút",
            "Tác vụ vẫn đang chạy. Hãy kiểm tra vị trí câu và cần câu.",
        ),
        Some("zh-TW") => (
            ["海岸釣魚", "魚塘釣魚", "星空街市繞橋釣魚"],
            "連續 5 分鐘無漁獲",
            "任務仍在執行，請檢查釣魚位置和釣竿。",
        ),
        Some("ja-JP") => (
            ["海岸釣り", "池釣り", "星空市場の橋釣り"],
            "で5分間釣果なし",
            "タスクは継続中です。釣り場と釣り竿を確認してください。",
        ),
        Some("ko-KR") => (
            ["해안 낚시", "연못 낚시", "별빛 시장 다리 낚시"],
            " 5분간 어획 없음",
            "작업이 계속 진행 중입니다. 낚시 위치와 낚싯대를 확인하세요.",
        ),
        _ => (
            ["海岸钓鱼", "鱼塘钓鱼", "星空街市绕桥钓鱼"],
            "连续 5 分钟无渔获",
            "任务仍在运行，请检查钓鱼位置和鱼竿。",
        ),
    };
    let label = match scene {
        FishingScene::Coast => names[0],
        FishingScene::Pond => names[1],
        FishingScene::Bazaar => names[2],
    };
    (format!("{label}{suffix}"), body)
}

fn prepare(
    config: Arc<AppConfigState>,
    run: Uuid,
    task: TaskPreference,
    current: impl FnOnce() -> bool,
) -> Option<impl std::future::Future<Output = ()>> {
    let snapshot = config.snapshot();
    if !task.enabled(&snapshot.value) {
        return None;
    }
    let plan = Plan::capture(&config, &snapshot, None)?;
    let (title, body) = message(task.scene, snapshot.value["settings"]["language"].as_str());
    Some(async move {
        let recipients = plan.recipients();
        let targets = plan.resolve(&config, &config.snapshot());
        if !task.enabled(&config.snapshot().value) || !current() {
            return;
        }
        delivery_history::track(
            &config,
            Uuid::new_v4(),
            Source::FishingNoCatch,
            Some(run),
            recipients.iter().map(|r| r.identity()),
            dispatch(targets, title, body.into(), None),
        )
        .await;
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn only_a_new_dry_spell_rearms_the_alert() {
        let mut episodes = Episodes::default();
        let signal = |cycle, active| NoCatch {
            task: 7,
            cycle,
            active,
        };
        let mut poll = |cycle, active| episodes.admit(signal(cycle, active));
        assert_eq!((0..10).filter(|_| poll(1, true)).count(), 1);
        assert!(!poll(1, false));
        assert!(!poll(1, true));
        assert!(poll(2, true));
        assert!(!poll(1, true));
    }

    #[test]
    fn alerts_identify_the_native_scene_in_every_language() {
        use FishingScene::*;
        for lang in ["zh-CN", "zh-TW", "en-US", "ja-JP", "ko-KR", "vi-VN"] {
            let titles = [Coast, Pond, Bazaar].map(|scene| message(scene, Some(lang)).0);
            if lang != "zh-CN" {
                assert_ne!(message(Coast, Some(lang)), message(Coast, None));
            }
            assert!(titles.iter().all(|title| title.contains('5')));
            assert_eq!(
                titles
                    .into_iter()
                    .collect::<std::collections::HashSet<_>>()
                    .len(),
                3
            );
        }
    }

    #[test]
    fn preference_is_unique_to_one_task_in_one_instance() {
        let pref = TaskPreference {
            instance: "i".into(),
            key: "a".into(),
            scene: FishingScene::Coast,
        };
        let mut data = json!({"instances":[{"id":"i","tasks":[{"id":"a","taskName":"fishing_coastal"},{"id":"b","taskName":"fishing_coastal","optionValues":{"SharedFishing_NoCatchNotify":{"value":true}}}]}]});
        assert!(!pref.enabled(&data));
        data["instances"][0]["tasks"][0]["id"] = json!("b");
        data["instances"][0]["tasks"][1]["id"] = json!("a");
        assert!(pref.enabled(&data));
        data["instances"][0]["tasks"][0]["id"] = json!("a");
        assert!(!pref.enabled(&data));
    }

    #[tokio::test]
    async fn opted_in_channels_share_one_safe_message() {
        use axum::{routing::post, Json, Router};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let router = Router::new().route(
            "/",
            post(move |Json(message): Json<serde_json::Value>| async move {
                tx.send(message).unwrap();
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let config = Arc::new(AppConfigState::open(&root, &root));
        let run = Uuid::new_v4();
        let channels = ["a", "b", "c"].map(|id| {
            json!({
                "type":"customWebhook", "enabled":id!="b", "id":id, "url":url,
                "body":r#"{"title":"{title}","text":"{content}"}"#
            })
        });
        let preference = |scene| TaskPreference {
            instance: "i".into(),
            key: format!("{scene:?}"),
            scene,
        };
        for (revision, delivery) in [
            json!({"enable":true}),
            json!({"enable":false}),
            json!({"enable":true}),
        ]
        .into_iter()
        .enumerate()
        {
            let tasks = [
                ("Coast", "fishing_coastal"),
                ("Pond", "fishing_inland_lake"),
                ("Bazaar", "fishing_bazaar_bridge"),
            ]
            .map(|(id, name)| {
                json!({
                    "id":id, "taskName":name,
                    "optionValues":{"SharedFishing_NoCatchNotify":{"type":"switch","value":revision>0}}
                })
            });
            config
                .commit(
                    revision as u64,
                    json!({
                        "version":"1.0","instances":[{"id":"i","tasks":tasks}],
                        "settings":{"externalNotification":{"delivery":delivery,"configs":channels}}
                    }),
                )
                .unwrap();
            let send = prepare(config.clone(), run, preference(FishingScene::Coast), || {
                true
            });
            if revision < 2 {
                assert!(send.is_none());
            } else {
                let live = std::cell::Cell::new(true);
                let stale = prepare(config.clone(), run, preference(FishingScene::Coast), || {
                    live.get()
                })
                .unwrap();
                live.set(false);
                stale.await;
                assert!(rx.try_recv().is_err());
                send.unwrap().await;
            }
        }
        for (scene, title) in [
            (FishingScene::Coast, "海岸钓鱼连续 5 分钟无渔获"),
            (FishingScene::Pond, "鱼塘钓鱼连续 5 分钟无渔获"),
            (FishingScene::Bazaar, "星空街市绕桥钓鱼连续 5 分钟无渔获"),
        ] {
            if scene != FishingScene::Coast {
                prepare(config.clone(), run, preference(scene), || true)
                    .unwrap()
                    .await;
            }
            for _ in 0..2 {
                assert_eq!(
                    rx.try_recv().unwrap(),
                    json!({"title":title,"text":"任务仍在运行，请检查钓鱼位置和鱼竿。"})
                );
            }
        }
        assert!(rx.try_recv().is_err());
        let history =
            serde_json::to_value(delivery_history::notification_delivery_history(&config)).unwrap();
        let entries = history["automatic"].as_array().unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0]["source"], "fishingNoCatch");
        assert_eq!(entries[0]["runId"], run.to_string());
        assert_eq!(entries[0]["channels"].as_array().unwrap().len(), 2);
        assert!(!history.to_string().contains(&url));
        assert!(!history.to_string().contains("无渔获"));
        server.abort();
        drop(config);
        std::fs::remove_dir_all(root).unwrap();
    }
}
