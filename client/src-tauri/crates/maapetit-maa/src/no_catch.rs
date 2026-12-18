use maa_framework::{common::TaskDetail, MaaStatus};
use serde::Deserialize;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum FishingScene {
    Coast,
    Pond,
    Bazaar,
}

impl FishingScene {
    pub(crate) fn running(detail: &TaskDetail) -> Option<Self> {
        if detail.status != MaaStatus::RUNNING {
            return None;
        }
        match detail.entry.as_str() {
            "MaaPetit_CoastalFishing" => Some(Self::Coast),
            "MaaPetit_InlandLakeFishing" => Some(Self::Pond),
            "MaaPetit_BazaarBridgeFishing" => Some(Self::Bazaar),
            _ => None,
        }
    }
}

#[test]
fn only_fishing_tasks_can_raise_alerts() {
    use FishingScene::*;
    for (entry, scene) in [
        ("MaaPetit_CoastalFishing", Some(Coast)),
        ("MaaPetit_InlandLakeFishing", Some(Pond)),
        ("MaaPetit_BazaarBridgeFishing", Some(Bazaar)),
        ("MaaPetit_CoastalPatrolTest", None),
        ("MaaPetit_Exploration", None),
        ("", None),
    ] {
        let mut detail = TaskDetail {
            entry: entry.into(),
            node_id_list: vec![],
            nodes: vec![],
            status: MaaStatus::RUNNING,
        };
        assert_eq!(FishingScene::running(&detail), scene);
        for status in [
            MaaStatus::PENDING,
            MaaStatus::FAILED,
            MaaStatus::SUCCEEDED,
            MaaStatus::INVALID,
        ] {
            detail.status = status;
            assert_eq!(FishingScene::running(&detail), None);
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct NoCatch {
    pub task: i64,
    pub cycle: u64,
    pub active: bool,
}

pub(crate) fn consume(line: &str, tx: &tokio::sync::watch::Sender<Option<NoCatch>>) -> bool {
    let Some(data) = line.strip_prefix("__MAAPETIT_FISHING_NO_CATCH_V2__") else {
        return false;
    };
    if data.len() <= 96 {
        if let Ok(event) = serde_json::from_str::<NoCatch>(data) {
            if event.task > 0 && event.cycle > 0 {
                // A catch must invalidate an alert even while the host opens credentials.
                tx.send_if_modified(|last| {
                    if let Some(old) = last {
                        if old.task == event.task
                            && (old.cycle > event.cycle
                                || (old.cycle == event.cycle && (!old.active || event.active)))
                        {
                            return false;
                        }
                    }
                    *last = Some(event);
                    true
                });
            }
        }
    }
    true
}

#[test]
fn only_live_protocol_transitions_are_accepted() {
    let (tx, mut rx) = tokio::sync::watch::channel(None);
    assert!(!consume("timeout", &tx));
    for data in [
        r#"{"task":1,"minutes":5}"#,
        r#"{"task":0,"cycle":1,"active":true}"#,
        r#"{"task":1,"cycle":0,"active":true}"#,
        r#"{"task":1,"cycle":1,"active":true,"text":"secret"}"#,
    ] {
        assert!(consume(
            &format!("__MAAPETIT_FISHING_NO_CATCH_V2__{data}"),
            &tx
        ));
    }
    assert!(!rx.has_changed().unwrap());
    let alert = r#"__MAAPETIT_FISHING_NO_CATCH_V2__{"task":1,"cycle":1,"active":true}"#;
    consume(alert, &tx);
    assert!(rx.borrow_and_update().unwrap().active);
    consume(alert, &tx);
    assert!(!rx.has_changed().unwrap());
    consume(&alert.replace("true", "false"), &tx);
    consume(alert, &tx);
    assert!(!rx.borrow_and_update().unwrap().active);
}
