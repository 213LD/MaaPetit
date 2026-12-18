use crate::{
    automatic_targets::{Plan, Recipient},
    delivery,
    delivery_history::{self, Source},
};
use maapetit_config::AppConfigState;
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Eq, Hash, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SubscriptionKind {
    Shopping,
    VegetablePrice,
}

struct Pending {
    token: uuid::Uuid,
    request_id: uuid::Uuid,
    deadline: Instant,
    plan: Option<Plan>,
}

#[derive(Default)]
struct Plans(HashMap<SubscriptionKind, Pending>);

static PLANS: LazyLock<Mutex<Plans>> = LazyLock::new(Default::default);
// Up to ten sequential lookups at 20s each, plus IPC and scheduling overhead.
const PLAN_LIFETIME: Duration = Duration::from_secs(240);
// After submission, reserve the slot through the 60s delivery deadline and local persistence.
const SUBMISSION_LIFETIME: Duration = Duration::from_secs(120);

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionNotification {
    token: String,
    request_id: String,
    recipients: Vec<Recipient>,
}

pub fn subscription_notification_available(config: &AppConfigState) -> bool {
    Plan::capture(config, &config.snapshot(), None).is_some()
}

pub fn begin_subscription_notification(
    config: &AppConfigState,
    kind: SubscriptionKind,
) -> Option<SubscriptionNotification> {
    let mut plans = PLANS.lock().ok()?;
    let time = Instant::now();
    plans.0.retain(|_, pending| pending.deadline > time);
    if plans.0.contains_key(&kind) {
        return None;
    }
    let plan = Plan::capture(config, &config.snapshot(), None)?;
    let token = uuid::Uuid::new_v4();
    let request_id = uuid::Uuid::new_v4();
    let recipients = plan.recipients();
    plans.0.insert(
        kind,
        Pending {
            token,
            request_id,
            deadline: time + PLAN_LIFETIME,
            plan: Some(plan),
        },
    );
    Some(SubscriptionNotification {
        token: token.to_string(),
        request_id: request_id.to_string(),
        recipients,
    })
}

impl Plans {
    fn take(&mut self, token: uuid::Uuid, now: Instant) -> Option<(Plan, uuid::Uuid, Source)> {
        let (kind, pending) = self.0.iter_mut().find(|(_, pending)| pending.token == token)?;
        if pending.deadline <= now {
            return None;
        }
        let plan = pending.plan.take()?;
        pending.deadline = now + SUBMISSION_LIFETIME;
        let source = match kind {
            SubscriptionKind::Shopping => Source::Shopping,
            SubscriptionKind::VegetablePrice => Source::VegetablePrice,
        };
        Some((plan, pending.request_id, source))
    }
}

pub fn cancel_subscription_notification(token: &str) {
    if let (Ok(token), Ok(mut plans)) = (uuid::Uuid::parse_str(token), PLANS.lock()) {
        plans.0.retain(|_, pending| pending.token != token);
    }
}

pub async fn submit_subscription_notification(
    config: &AppConfigState,
    token: &str,
    title: String,
    body: String,
) -> Vec<maapetit_notification::ChannelDeliveryResult> {
    let Some((plan, request_id, source)) = uuid::Uuid::parse_str(token)
        .ok()
        .and_then(|token| PLANS.lock().ok()?.take(token, Instant::now()))
    else {
        return Vec::new();
    };
    let recipients = plan.recipients();
    let targets = plan.resolve(config, &config.snapshot());
    delivery_history::track(
        config,
        request_id,
        source,
        None,
        recipients.iter().map(|target| target.identity()),
        async {
            if targets.is_empty() || title.trim().is_empty() || body.trim().is_empty() {
                return Vec::new();
            }
            delivery::dispatch(targets, title, body, None).await
        },
    ).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn desk_subscription_submits_the_batch_once_through_the_host() {
        use axum::{routing::post, Json, Router};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let router = Router::new().route(
            "/",
            post(move |Json(message): Json<serde_json::Value>| async move {
                tx.send(message).unwrap();
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let config = AppConfigState::open(&root, &root);
        config
            .commit(
                0,
                json!({
                    "version":"1.0","instances":[],
                    "settings":{"externalNotification":{
                        "delivery":{"enable":true},
                        "configs":[{"id":"shop","type":"customWebhook","url":url,
                            "body":r#"{"title":"{title}","text":"{content}"}"#}],
                    }},
                }),
            )
            .unwrap();

        let shopping = SubscriptionKind::Shopping;
        let plan = begin_subscription_notification(&config, shopping).unwrap();
        assert!(begin_subscription_notification(&config, shopping).is_none());
        let title = "购物提醒";
        let text = "小麦\n星空码：AB12CD34";
        let receipts =
            submit_subscription_notification(&config, &plan.token, title.into(), text.into()).await;
        assert_eq!(receipts.len(), 1);
        assert!(receipts[0].accepted());
        assert_eq!(rx.try_recv().unwrap(), json!({"title":title,"text":text}));
        assert!(
            submit_subscription_notification(&config, &plan.token, title.into(), text.into())
                .await
                .is_empty()
        );
        assert!(begin_subscription_notification(&config, shopping).is_none());
        cancel_subscription_notification(&plan.token);
        let next = begin_subscription_notification(&config, shopping).unwrap();
        cancel_subscription_notification(&next.token);
        assert!(rx.try_recv().is_err());
        let history = serde_json::to_value(crate::notification_delivery_history(&config)).unwrap();
        assert_eq!(history["automatic"].as_array().unwrap().len(), 1);
        assert_eq!(history["automatic"][0]["requestId"], plan.request_id);
        assert_eq!(history["automatic"][0]["channels"][0]["status"], "accepted");
        assert!(history["tests"].as_array().unwrap().is_empty());
        let public_json = history.to_string();
        assert!(!public_json.contains(&url));
        assert!(!public_json.contains(text));
        assert!(!public_json.contains(&plan.token));

        server.abort();
        drop(config);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn subscription_plan_expires_and_can_be_claimed_once() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let config = AppConfigState::open(&root, &root);
        config.commit(0, json!({
            "version":"1.0","instances":[],
            "settings":{"externalNotification":{
                "delivery":{"enable":true},
                "configs":[{"id":"hook","type":"customWebhook","url":"http://127.0.0.1:1","body":"{}"}],
            }},
        })).unwrap();
        let time = Instant::now();
        let make_pending = || Pending {
            request_id: uuid::Uuid::new_v4(),
            token: uuid::Uuid::new_v4(),
            deadline: time + PLAN_LIFETIME,
            plan: Plan::capture(&config, &config.snapshot(), None),
        };
        let shopping = make_pending();
        let price = make_pending();
        let (shopping_token, price_token) = (shopping.token, price.token);
        let mut plans = Plans(HashMap::from([
            (SubscriptionKind::Shopping, shopping),
            (SubscriptionKind::VegetablePrice, price),
        ]));
        // Ten sequential requests can each consume nearly 20 seconds.
        let slow_batch = time + Duration::from_secs(200);
        assert!(plans.take(shopping_token, slow_batch).is_some());
        assert!(plans.take(shopping_token, slow_batch).is_none());
        assert!(plans.take(price_token, time + PLAN_LIFETIME).is_none());
        drop(config);
        std::fs::remove_dir_all(root).unwrap();
    }
}
