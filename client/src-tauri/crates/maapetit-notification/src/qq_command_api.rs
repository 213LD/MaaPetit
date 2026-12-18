//! QQ Bot API helpers for the inbound command gateway.
//!
//! Token caching and response validation intentionally reuse the same pieces as
//! automatic QQ notifications (`QqReceipt` and the shared access-token cache).

use std::time::Duration;

const QQ_API_BASE: &str = "https://api.sgroup.qq.com";
const QQ_USER_AGENT: &str = "MaaPetit QQ Official Bot";

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .retry(reqwest::retry::never())
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(QQ_USER_AGENT)
        .build()
        .map_err(|_| "创建 QQ 请求客户端失败".to_string())
}

/// Whether the caller can retry with a simpler message format after a failure.
///
/// Only a confirmed rejection means the request was not accepted. Timeouts,
/// transport errors and malformed receipts stay `Unknown` so a caller never
/// sends a duplicate fallback message after an ambiguous request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum QqSendFailure {
    Auth { http: u16, code: Option<i64> },
    Rejected { http: u16, code: Option<i64> },
    Unknown { http: Option<u16>, reason: &'static str },
}

impl QqSendFailure {
    pub fn is_auth(&self) -> bool {
        matches!(self, Self::Auth { .. })
    }

    pub fn allows_fallback(&self) -> bool {
        matches!(self, Self::Rejected { .. })
    }

    pub fn safe_message(&self) -> String {
        match self {
            Self::Auth { http, code } => format!(
                "QQ 令牌无效或已过期（HTTP {http}{}）",
                code.map(|code| format!("，错误码 {code}")).unwrap_or_default()
            ),
            Self::Rejected { http, code } => format!(
                "QQ 拒绝发送（HTTP {http}{}）",
                code.map(|code| format!("，错误码 {code}")).unwrap_or_default()
            ),
            Self::Unknown { reason, .. } => format!("QQ 发送结果未确认：{reason}"),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum ReceiptDecision {
    Accepted,
    Auth(Option<i64>),
    Rejected(Option<i64>),
    Unknown(&'static str),
}

fn classify_response(status: reqwest::StatusCode, body: &[u8]) -> ReceiptDecision {
    let receipt = std::str::from_utf8(body)
        .ok()
        .filter(|text| text.trim_start().starts_with('{'))
        .and_then(|text| serde_json::from_str::<crate::QqReceipt>(text).ok());
    let code = receipt.as_ref().and_then(crate::QqReceipt::rejection_code);
    let has_message_id = receipt
        .as_ref()
        .is_some_and(crate::QqReceipt::has_message_id);
    let rejects_token = receipt
        .as_ref()
        .is_some_and(crate::QqReceipt::rejects_token);
    if has_message_id {
        if status.is_success()
            && receipt
                .as_ref()
                .is_some_and(crate::QqReceipt::confirms_acceptance)
        {
            return ReceiptDecision::Accepted;
        }
        // An id means the request may have been accepted. Never refresh the
        // token or send a fallback after an ambiguous receipt with an id.
        return ReceiptDecision::Unknown("回执未确认受理");
    }
    if rejects_token || status == reqwest::StatusCode::UNAUTHORIZED {
        return ReceiptDecision::Auth(code);
    }
    if status.is_success() {
        if receipt.is_some() && code.is_some() {
            return ReceiptDecision::Rejected(code);
        }
        return ReceiptDecision::Unknown("回执未确认受理");
    }
    if status.is_client_error() {
        if matches!(
            status,
            reqwest::StatusCode::REQUEST_TIMEOUT | reqwest::StatusCode::TOO_MANY_REQUESTS
        ) {
            return ReceiptDecision::Unknown("服务端返回错误");
        }
        return ReceiptDecision::Rejected(code);
    }
    ReceiptDecision::Unknown("服务端返回错误")
}

/// Shared access-token cache lookup (may return a still-valid cached token).
pub async fn qq_access_token(app_id: &str, app_secret: &str) -> Result<String, String> {
    crate::qq_bot_access_token(app_id, app_secret).await
}

/// Drop the cached token after an authentication failure.
pub fn qq_invalidate_token(app_id: &str, token: &str) {
    crate::qq_bot_invalidate_token(app_id, token);
}

/// Resolve the WebSocket gateway URL for the bot.
pub async fn qq_gateway_url(app_id: &str, token: &str) -> Result<String, String> {
    let response = client()?
        .get(format!("{QQ_API_BASE}/gateway"))
        .header("Authorization", format!("QQBot {token}"))
        .send()
        .await
        .map_err(|_| "获取 QQ 网关地址失败：网络请求失败".to_string())?;
    let status = response.status();
    if matches!(
        status,
        reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN
    ) {
        crate::qq_bot_invalidate_token(app_id, token);
    }
    if !status.is_success() {
        return Err(format!("获取 QQ 网关地址失败（HTTP {}）", status.as_u16()));
    }
    let value: serde_json::Value = response
        .json()
        .await
        .map_err(|_| "解析 QQ 网关响应失败".to_string())?;
    value
        .get("url")
        .and_then(|v| v.as_str())
        .filter(|u| !u.is_empty())
        .map(str::to_string)
        .ok_or_else(|| format!("获取 QQ 网关地址失败（HTTP {}）", status.as_u16()))
}

/// Send one C2C reply segment.
///
/// `content` / `markdown` must already fit one QQ message; callers use the
/// shared `qq_bot_text_chunks` / `qq_bot_markdown_chunks` helpers.
/// Returns `Ok(())` only for a 2xx response with a receipt that confirms
/// acceptance, matching the automatic notification path's `QqReceipt`.
pub struct QqReplyRequest<'a> {
    pub token: &'a str,
    pub app_id: &'a str,
    pub openid: &'a str,
    pub msg_id: Option<&'a str>,
    pub seq: u64,
    pub content: &'a str,
    pub markdown: Option<&'a str>,
    pub keyboard_rows: Option<serde_json::Value>,
}

pub async fn qq_send_reply(
    request: QqReplyRequest<'_>,
) -> Result<(), QqSendFailure> {
    let QqReplyRequest {
        token,
        app_id,
        openid,
        msg_id,
        seq,
        content,
        markdown,
        keyboard_rows,
    } = request;
    let mut payload = serde_json::json!({
        "msg_seq": seq,
        "msg_type": if markdown.is_some() { 2 } else { 0 },
    });
    if let Some(id) = msg_id.filter(|id| !id.is_empty()) {
        payload["msg_id"] = serde_json::Value::String(id.to_string());
    }
    if let Some(md) = markdown {
        payload["markdown"] = serde_json::json!({ "content": md });
        if let Some(rows) = keyboard_rows {
            payload["keyboard"] = serde_json::json!({ "content": { "rows": rows } });
        }
    } else {
        payload["content"] = serde_json::Value::String(content.to_string());
    }

    let request = client()
        .map_err(|_| QqSendFailure::Unknown {
            http: None,
            reason: "客户端初始化失败",
        })?
        .post(format!(
            "{QQ_API_BASE}/v2/users/{}/messages",
            urlencoding::encode(openid)
        ))
        .header("Authorization", format!("QQBot {token}"))
        .header("X-Union-Appid", app_id)
        .json(&payload);

    let response = request.send().await.map_err(|error| QqSendFailure::Unknown {
        http: None,
        reason: if error.is_timeout() {
            "请求超时"
        } else {
            "网络请求失败"
        },
    })?;
    let status = response.status();
    let http = status.as_u16();
    let body = response.bytes().await.map_err(|_| QqSendFailure::Unknown {
        http: Some(http),
        reason: "读取响应失败",
    })?;
    let decision = classify_response(status, &body);
    match decision {
        ReceiptDecision::Accepted => Ok(()),
        ReceiptDecision::Auth(code) => {
            crate::qq_bot_invalidate_token(app_id, token);
            log::warn!("QQ command reply auth failed http={http} qq_code={code:?}");
            Err(QqSendFailure::Auth { http, code })
        }
        ReceiptDecision::Rejected(code) => {
            log::warn!("QQ command reply rejected http={http} qq_code={code:?}");
            Err(QqSendFailure::Rejected { http, code })
        }
        ReceiptDecision::Unknown(reason) => {
            log::warn!("QQ command reply unconfirmed http={http} qq_code=None reason={reason}");
            Err(QqSendFailure::Unknown {
                http: Some(http),
                reason,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status(code: u16) -> reqwest::StatusCode {
        reqwest::StatusCode::from_u16(code).unwrap()
    }

    #[test]
    fn only_confirmed_2xx_receipts_are_accepted() {
        assert_eq!(
            classify_response(status(200), br#"{"id":"m","timestamp":"1710000000"}"#),
            ReceiptDecision::Accepted
        );
        assert_eq!(
            classify_response(status(200), br#"{"id":"m"}"#),
            ReceiptDecision::Unknown("回执未确认受理")
        );
        assert_eq!(
            classify_response(status(200), b"ok"),
            ReceiptDecision::Unknown("回执未确认受理")
        );
        assert_eq!(
            classify_response(
                status(200),
                br#"{"id":"m","timestamp":"1710000000","code":1}"#
            ),
            ReceiptDecision::Unknown("回执未确认受理")
        );
    }

    #[test]
    fn business_codes_and_auth_failures_are_classified() {
        assert_eq!(
            classify_response(status(200), br#"{"code":123,"retcode":0}"#),
            ReceiptDecision::Rejected(Some(123))
        );
        assert_eq!(
            classify_response(status(400), br#"{"code":40054004}"#),
            ReceiptDecision::Rejected(Some(40054004))
        );
        assert_eq!(
            classify_response(status(401), b""),
            ReceiptDecision::Auth(None)
        );
        assert_eq!(
            classify_response(status(200), br#"{"code":401}"#),
            ReceiptDecision::Auth(Some(401))
        );
        assert_eq!(
            classify_response(status(500), b"error"),
            ReceiptDecision::Unknown("服务端返回错误")
        );
    }

    #[test]
    fn ambiguous_receipts_and_transient_errors_never_trigger_fallback() {
        assert_eq!(
            classify_response(status(401), br#"{"id":"m","code":401}"#),
            ReceiptDecision::Unknown("回执未确认受理")
        );
        assert_eq!(
            classify_response(status(400), br#"{"id":"m"}"#),
            ReceiptDecision::Unknown("回执未确认受理")
        );
        assert_eq!(
            classify_response(status(408), b""),
            ReceiptDecision::Unknown("服务端返回错误")
        );
        assert_eq!(
            classify_response(status(429), b""),
            ReceiptDecision::Unknown("服务端返回错误")
        );
        assert_eq!(
            classify_response(status(403), b""),
            ReceiptDecision::Rejected(None)
        );
        assert_eq!(
            classify_response(status(403), br#"{"code":11200}"#),
            ReceiptDecision::Auth(Some(11200))
        );
    }

    #[test]
    fn shared_chunk_helpers_do_not_drop_text() {
        let text = "a".repeat(9000);
        let chunks = crate::qq_bot_text_chunks(&text);
        assert!(chunks.len() > 1);
        assert!(chunks.iter().all(|chunk| chunk.chars().count() <= 3800));
        let markdown = "line\n".repeat(900);
        let chunks = crate::qq_bot_markdown_chunks(&markdown).unwrap();
        assert!(chunks.len() > 1);
        assert!(chunks.iter().all(|chunk| !chunk.is_empty()));
    }
}
