//! 外部通知发送（移植自 MAA 外部通知设置的发送层设计）
//!
//! 每个渠道实现同一个 `send` 入口，分发命令并发逐渠道发送、隔离失败：
//! 单个渠道出错不影响其他渠道，结果逐条按配置顺序返回前端。
//! 各渠道的地址 / 令牌常内嵌密钥，错误信息一律不带 URL（沿用 `send_run_webhook` 的口径），
//! 也不回显请求头与请求体内容。
//!
//! 批次、QQ 渠道和单请求使用单调时钟的绝对截止。协调器在所有任务退出后汇总投递进度。
//!
//! QQ 渠道走腾讯官方为 OpenClaw 生态提供的「扫码绑定个人机器人」通道（见 qq_bot 一节）：
//! 普通开放平台机器人的主动推送已于 2025-04-21 下线，但扫码绑定的个人机器人对绑定者
//! （须先加为 QQ 好友）主动私聊是该通道的设计能力，AUTO-MAS 的同名渠道即按此实现。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

/// 单次 HTTP 请求超时（秒）：约束每一次 HTTP 请求，而非整个渠道的累计耗时
const CHANNEL_TIMEOUT_SECS: u64 = 15;
/// 批量发送总超时（秒）：到期后未完成的渠道任务被统一取消，不会后台继续发送
const TOTAL_TIMEOUT_SECS: u64 = 60;
/// QQ 分段发送的渠道内部截止（秒）：须小于批量总超时，超限的分段直接放弃
const QQ_SEND_DEADLINE_SECS: u64 = 45;
/// 绑定轮询失败日志的最小间隔（秒）：轮询每 2.5 秒一次，持续失败时只保留首条与
/// 周期性摘要，避免刷屏；恢复或重新发起绑定会重置，保证后续失败仍可诊断。
const QQ_BIND_POLL_ERROR_LOG_INTERVAL: Duration = Duration::from_secs(30);
/// 错误链遍历上限：避免异常 source 链成环时阻塞（标准错误链通常只有几层）。
const ERROR_SOURCE_CHAIN_LIMIT: usize = 16;

/// 网络诊断日志里的操作白名单。只记录固定枚举，不把 URL、会话 id 等运行期数据带进日志。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NotificationOperation {
    QqBindStart,
    QqBindPoll,
    QqToken,
    QqSend,
    CustomWebhook,
    LegacyWebhook,
}

impl NotificationOperation {
    fn as_str(self) -> &'static str {
        match self {
            Self::QqBindStart => "qq_bind_start",
            Self::QqBindPoll => "qq_bind_poll",
            Self::QqToken => "qq_token",
            Self::QqSend => "qq_send",
            Self::CustomWebhook => "custom_webhook",
            Self::LegacyWebhook => "legacy_webhook",
        }
    }
}

/// 请求所处阶段：用于区分「连接都没建立」与「已收到响应但读取失败」。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RequestStage {
    ClientBuild,
    RequestSend,
    ResponseRead,
}

impl RequestStage {
    fn as_str(self) -> &'static str {
        match self {
            Self::ClientBuild => "client_build",
            Self::RequestSend => "request_send",
            Self::ResponseRead => "response_read",
        }
    }
}

/// 从 reqwest 错误中提取的结构化诊断信息。
///
/// 安全约束：不保存 / 输出 `reqwest::Error` 的 Debug、Display 或完整 source 链。
/// 只保留固定枚举与布尔标记；io 错误仅取 `ErrorKind`（固定枚举）和数字 errno。
/// `request_send` 阶段可能包含 DNS、TCP、TLS、代理等任何一种失败，因此不能仅凭
/// `is_connect` 推断为证书问题；本结构刻意不提供该结论。
#[derive(Debug, Clone)]
struct NetworkDiagnostic {
    operation: NotificationOperation,
    stage: RequestStage,
    is_timeout: bool,
    is_connect: bool,
    is_request: bool,
    io_kind: Option<String>,
    os_error: Option<i32>,
    http_status: Option<u16>,
}

impl NetworkDiagnostic {
    fn from_reqwest(
        operation: NotificationOperation,
        stage: RequestStage,
        error: &reqwest::Error,
        http_status: Option<u16>,
    ) -> Self {
        let (io_kind, os_error) = io_error_fields(error);
        Self {
            operation,
            stage,
            is_timeout: error.is_timeout(),
            is_connect: error.is_connect(),
            is_request: error.is_request(),
            io_kind,
            os_error,
            http_status,
        }
    }

    /// 面向用户的提示：可操作、不泄露底层文本，也不把连接失败推断成 TLS/证书错误。
    fn user_message(&self) -> &'static str {
        if self.is_timeout {
            return "请求超时，请检查网络后重试。";
        }
        if self.is_connect {
            return "无法建立网络连接，请检查网络或代理设置。";
        }
        match self.stage {
            RequestStage::ResponseRead => "读取服务响应失败，具体诊断信息已记录到日志。",
            RequestStage::ClientBuild => "无法初始化网络请求，具体诊断信息已记录到日志。",
            RequestStage::RequestSend => "请求发送失败，具体诊断信息已记录到日志。",
        }
    }

    /// 单行白名单日志。字段顺序固定，便于反馈者按字段贴回；不含任何 URL / 头 / 正文 /
    /// 凭据 / 错误 Display。
    fn log_line(&self, suppressed: u32) -> String {
        format!(
            "notification_network_error operation={} stage={} is_timeout={} is_connect={} is_request={} io_kind={} os_error={} http_status={} suppressed={suppressed}",
            self.operation.as_str(),
            self.stage.as_str(),
            self.is_timeout,
            self.is_connect,
            self.is_request,
            self.io_kind.as_deref().unwrap_or("-"),
            self.os_error
                .map_or_else(|| "-".to_string(), |value| value.to_string()),
            self.http_status
                .map_or_else(|| "-".to_string(), |value| value.to_string()),
        )
    }

    fn emit(&self) {
        log::warn!("{}", self.log_line(0));
    }

    /// 绑定轮询专用：每个会话独立限频，避免多个绑定流程互相压制或互相重置。
    fn emit_throttled(&self, throttle: &Mutex<PollErrorLogThrottle>) {
        let suppressed = match throttle.lock() {
            Ok(mut throttle) => match throttle.allow(Instant::now()) {
                Some(suppressed) => suppressed,
                None => return,
            },
            // 限频状态异常时宁可多记一条，也不要丢失诊断。
            Err(_) => 0,
        };
        log::warn!("{}", self.log_line(suppressed));
    }
}

#[derive(Debug, Default)]
struct PollErrorLogThrottle {
    last_emitted: Option<Instant>,
    suppressed: u32,
}

impl PollErrorLogThrottle {
    /// 返回本次允许输出时应附带的被抑制条数；返回 None 表示本次应静默。
    fn allow(&mut self, now: Instant) -> Option<u32> {
        if let Some(last) = self.last_emitted {
            if now
                .checked_duration_since(last)
                .is_some_and(|elapsed| elapsed < QQ_BIND_POLL_ERROR_LOG_INTERVAL)
            {
                self.suppressed = self.suppressed.saturating_add(1);
                return None;
            }
        }
        self.last_emitted = Some(now);
        Some(std::mem::take(&mut self.suppressed))
    }

    fn reset(&mut self) {
        self.last_emitted = None;
        self.suppressed = 0;
    }
}

fn reset_poll_error_log_throttle(throttle: &Mutex<PollErrorLogThrottle>) {
    if let Ok(mut throttle) = throttle.lock() {
        throttle.reset();
    }
}

/// 只从错误链中提取明确的类型化字段：`std::io::Error` 的 kind 与 errno。
/// 不读取 / 记录 io 错误的 Display 文本，因为它可能包含地址等运行期信息。
fn io_error_fields(error: &reqwest::Error) -> (Option<String>, Option<i32>) {
    let mut source = std::error::Error::source(error);
    for _ in 0..ERROR_SOURCE_CHAIN_LIMIT {
        let Some(current) = source else {
            break;
        };
        if let Some(io_error) = current.downcast_ref::<std::io::Error>() {
            return (
                Some(format!("{:?}", io_error.kind())),
                io_error.raw_os_error(),
            );
        }
        source = current.source();
    }
    (None, None)
}

/// 记录一条脱敏诊断并返回用户提示。所有 reqwest 错误都应在调用 `to_string()` 前经过这里。
fn report_reqwest_error(
    operation: NotificationOperation,
    stage: RequestStage,
    error: &reqwest::Error,
    http_status: Option<u16>,
) -> String {
    let diagnostic = NetworkDiagnostic::from_reqwest(operation, stage, error, http_status);
    diagnostic.emit();
    diagnostic.user_message().to_string()
}

fn report_reqwest_error_throttled(
    operation: NotificationOperation,
    stage: RequestStage,
    error: &reqwest::Error,
    http_status: Option<u16>,
    throttle: &Mutex<PollErrorLogThrottle>,
) -> String {
    let diagnostic = NetworkDiagnostic::from_reqwest(operation, stage, error, http_status);
    diagnostic.emit_throttled(throttle);
    diagnostic.user_message().to_string()
}

/// 前端外部通知配置（与 TS `ExternalNotificationConfig` 联合类型对应，扁平结构 + type 判别）
#[derive(Debug, Clone, Deserialize)]
pub struct NotificationConfig {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    // customWebhook / legacyWebhook
    pub url: Option<String>,
    pub headers: Option<String>,
    pub body: Option<String>,
    // qqBot（扫码绑定后回填）
    #[serde(rename = "appId")]
    pub app_id: Option<String>,
    #[serde(rename = "appSecret")]
    pub app_secret: Option<String>,
    #[serde(rename = "userOpenid")]
    pub user_openid: Option<String>,
    pub format: Option<String>,
    #[serde(rename = "qqMarkdown")]
    pub qq_markdown: Option<String>,
}

/// 单个渠道的发送结果
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationChannelResult {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub success: bool,
    pub error: Option<String>,
}

fn http_client(
    operation: NotificationOperation,
    timeout_secs: u64,
) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|error| report_reqwest_error(operation, RequestStage::ClientBuild, &error, None))
}

fn ensure_http_url(url: &str) -> Result<(), String> {
    if (url.starts_with("https://") || url.starts_with("http://"))
        && reqwest::Url::parse(url).is_ok_and(|url| url.has_host())
    {
        Ok(())
    } else {
        Err("地址需要以 http:// 或 https:// 开头".to_string())
    }
}

fn status_error(status: reqwest::StatusCode) -> String {
    format!("服务返回 {}", status.as_u16())
}

/// 把标题 / 内容嵌入 JSON 字符串字面量时的转义：用 serde_json 生成字符串表示再去掉外层引号，
/// 覆盖引号、反斜杠、Tab、CR、LF 及其他控制字符，且保留原始换行语义（\r 不丢弃）。
fn escape_json_string(value: &str) -> String {
    let serialized = serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string());
    serialized
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or("")
        .to_string()
}

/// 检查模板中所有占位符是否都位于 JSON 字符串字面量内（跟踪引号与转义状态）。
/// 占位符值是按 JSON 字符串内容转义的，放在字符串外会改变 JSON 结构或类型，一律拒绝。
fn placeholders_inside_strings(template: &str) -> bool {
    let bytes = template.as_bytes();
    let mut in_string = false;
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' if in_string => {
                i += 2;
                continue;
            }
            b'"' => in_string = !in_string,
            b'{' if !in_string => {
                for placeholder in ["{title}", "{content}", "{time}"] {
                    if template[i..].starts_with(placeholder) {
                        return false;
                    }
                }
            }
            _ => {}
        }
        i += 1;
    }
    true
}

const PLACEHOLDER_SENTINELS: [(&str, &str); 3] = [
    ("{title}", "__MXU_PH_TITLE__"),
    ("{content}", "__MXU_PH_CONTENT__"),
    ("{time}", "__MXU_PH_TIME__"),
];

/// 单次扫描替换占位符：只替换模板中原本出现的占位符，已插入的值不再被扫描，
/// 避免标题 / 正文里恰好含有「{time}」等字样时被二次替换。
fn substitute_placeholders(template: &str, values: &[(&str, String)]) -> String {
    let mut rendered = String::with_capacity(template.len());
    let mut rest = template;
    while !rest.is_empty() {
        let mut matched = false;
        for (placeholder, value) in values {
            if let Some(tail) = rest.strip_prefix(placeholder) {
                rendered.push_str(value);
                rest = tail;
                matched = true;
                break;
            }
        }
        if matched {
            continue;
        }
        let ch_len = rest.chars().next().map_or(1, |c| c.len_utf8());
        rendered.push_str(&rest[..ch_len]);
        rest = &rest[ch_len..];
    }
    rendered
}

/// 占位符不得位于 JSON 键名中：先用哨兵值渲染并解析模板，任一键名包含哨兵即拒绝。
/// 探针解析失败（模板本身结构不合法）时不在此处报错，交给最终 JSON 校验给出统一错误。
fn placeholders_not_in_keys(template: &str) -> bool {
    let values: Vec<(&str, String)> = PLACEHOLDER_SENTINELS
        .iter()
        .map(|(placeholder, sentinel)| (*placeholder, sentinel.to_string()))
        .collect();
    let probe = substitute_placeholders(template, &values);
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&probe) else {
        return true;
    };
    fn key_contains_sentinel(value: &serde_json::Value) -> bool {
        match value {
            serde_json::Value::Object(map) => map.iter().any(|(key, child)| {
                PLACEHOLDER_SENTINELS
                    .iter()
                    .any(|(_, sentinel)| key.contains(sentinel))
                    || key_contains_sentinel(child)
            }),
            serde_json::Value::Array(items) => items.iter().any(key_contains_sentinel),
            _ => false,
        }
    }
    !key_contains_sentinel(&parsed)
}

/// 渲染 CustomWebhook 请求体：替换 {title} / {content} / {time} 后校验整体是合法 JSON。
/// 模板约定：占位符必须位于 JSON 字符串值内（不能位于键名或字符串外）；替换后不是
/// 合法 JSON 时拒绝发送并报错，错误信息不回显请求体内容（可能内嵌凭据）。
fn render_custom_body(
    body_template: &str,
    title: &str,
    content: &str,
    time: &str,
) -> Result<String, String> {
    if !placeholders_inside_strings(body_template) {
        return Err("请求体模板中的占位符必须位于 JSON 字符串值内".to_string());
    }
    if !placeholders_not_in_keys(body_template) {
        return Err("请求体模板中的占位符不能位于 JSON 键名中".to_string());
    }
    let body = substitute_placeholders(
        body_template,
        &[
            ("{title}", escape_json_string(title)),
            ("{content}", escape_json_string(content)),
            ("{time}", time.to_string()),
        ],
    );
    if serde_json::from_str::<serde_json::Value>(&body).is_err() {
        return Err("请求体模板替换后不是合法 JSON，请检查模板".to_string());
    }
    Ok(body)
}

/// 解析 CustomWebhook 请求头（每行「名称: 值」）。
/// 非法行、空名称、重复名称（不区分大小写）都明确报错，只报行号 / 头名称，不回显头的值。
fn parse_custom_headers(
    headers: &str,
) -> Result<Vec<(reqwest::header::HeaderName, reqwest::header::HeaderValue)>, String> {
    let mut parsed = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for (index, line) in headers.lines().enumerate() {
        let line_no = index + 1;
        if line.trim().is_empty() {
            continue;
        }
        let mut parts = line.splitn(2, ':');
        let (Some(name), Some(value)) = (parts.next(), parts.next()) else {
            return Err(format!("请求头第 {line_no} 行格式无效（应为「名称: 值」）"));
        };
        let name = name.trim();
        let name_parsed = reqwest::header::HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| format!("请求头第 {line_no} 行名称无效"))?;
        if !seen.insert(name.to_ascii_lowercase()) {
            return Err(format!("请求头第 {line_no} 行名称重复"));
        }
        let value_parsed = reqwest::header::HeaderValue::from_str(value.trim())
            .map_err(|_| format!("请求头第 {line_no} 行的值无效"))?;
        parsed.push((name_parsed, value_parsed));
    }
    Ok(parsed)
}

/// 自定义 Webhook：POST JSON，Body 模板支持 {title} / {content} / {time}，Headers 每行 "名称: 值"
fn custom_webhook_request(
    client: &reqwest::Client,
    config: &NotificationConfig,
    title: &str,
    content: &str,
) -> Result<reqwest::Request, String> {
    let url = config.url.as_deref().unwrap_or("").trim();
    let body_template = config.body.as_deref().unwrap_or("");
    if url.is_empty() || body_template.trim().is_empty() {
        return Err("Webhook 地址或请求体模板为空".to_string());
    }
    ensure_http_url(url)?;
    let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
    let body = render_custom_body(body_template, title, content, &now)?;
    let headers = parse_custom_headers(config.headers.as_deref().unwrap_or(""))?;

    let mut request = client.post(url).body(body);
    request = request.header(reqwest::header::CONTENT_TYPE, "application/json");
    for (name, value) in headers {
        request = request.header(name, value);
    }

    request
        .build()
        .map_err(|_| "Webhook 请求配置无效".to_string())
}

// ---------- QQ 官方机器人（OpenClaw 扫码绑定个人机器人，C2C 私聊） ----------
//
// 机制（与 AUTO-MAS 的 openclaw_qq 渠道同源，2026-12-07 按其源码核实）：
// 绑定走腾讯官方 lite 接口：create_bind_task 下发二维码，poll_bind_result 在扫码确认后
// 返回 bot_appid、AES-256-GCM 加密的 bot_encrypt_secret（用建任务时本地生成的密钥解密）
// 与扫码用户的 user_openid。发送为无入站上下文的主动私聊：POST /v2/users/{openid}/messages，
// 只带递增 msg_seq；前置条件是扫码用户已在 QQ 中添加该机器人为好友（错误码 40054004）。
// 本期只做 C2C 私聊；群聊需网关事件发现 group_openid，后续与 WebSocket 网关一并实现。

const QQ_PORTAL_BASE_URL: &str = "https://q.qq.com";
const QQ_API_BASE_URL: &str = "https://api.sgroup.qq.com";
const QQ_TOKEN_URL: &str = "https://bots.qq.com/app/getAppAccessToken";
const QQ_BIND_TTL: Duration = Duration::from_secs(5 * 60);
const QQ_TEXT_CHUNK_LIMIT: usize = 3800;
const QQ_USER_AGENT: &str = "MaaPetit QQ Official Bot";

struct QqBindSession {
    task_id: String,
    aes_key: [u8; 32],
    created_at: Instant,
    /// 绑定轮询失败日志限频状态：随会话创建，随会话删除/替换释放。
    poll_error_log: Arc<Mutex<PollErrorLogThrottle>>,
}

static QQ_BIND_SESSIONS: LazyLock<Mutex<HashMap<String, QqBindSession>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static QQ_MSG_SEQ: AtomicU64 = AtomicU64::new(0);
/// (app_id, access_token, 到期时刻)；绑定凭据变更时按 app_id 不匹配自然失效
static QQ_TOKEN_CACHE: LazyLock<Mutex<Option<(String, String, Instant)>>> =
    LazyLock::new(|| Mutex::new(None));

fn qq_business_code(value: &serde_json::Value) -> Option<i64> {
    ["code", "retcode", "errcode", "errno"]
        .iter()
        .find_map(|name| {
            value.get(name).and_then(|v| {
                v.as_i64()
                    .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
            })
        })
}

fn qq_business_message(value: &serde_json::Value) -> String {
    for name in ["message", "msg", "errmsg", "error_description"] {
        if let Some(text) = value.get(name).and_then(|v| v.as_str()) {
            if !text.trim().is_empty() {
                return text.trim().to_string();
            }
        }
    }
    "未知错误".to_string()
}

/// 调用 q.qq.com lite 接口；错误只提取业务码与描述，不回显完整响应（轮询响应含加密凭据）。
async fn qq_portal_request(
    operation: NotificationOperation,
    path: &str,
    body: serde_json::Value,
    poll_log_throttle: Option<Arc<Mutex<PollErrorLogThrottle>>>,
) -> Result<serde_json::Value, String> {
    let response = http_client(operation, CHANNEL_TIMEOUT_SECS)?
        .post(format!("{QQ_PORTAL_BASE_URL}{path}"))
        .header("User-Agent", QQ_USER_AGENT)
        .json(&body)
        .send()
        .await
        .map_err(|error| match poll_log_throttle.as_deref() {
            Some(throttle) => report_reqwest_error_throttled(
                operation,
                RequestStage::RequestSend,
                &error,
                None,
                throttle,
            ),
            None => report_reqwest_error(operation, RequestStage::RequestSend, &error, None),
        })?;
    let status = response.status();
    let text = response.text().await.map_err(|error| {
        let http_status = Some(status.as_u16());
        match poll_log_throttle.as_deref() {
            Some(throttle) => report_reqwest_error_throttled(
                operation,
                RequestStage::ResponseRead,
                &error,
                http_status,
                throttle,
            ),
            None => {
                report_reqwest_error(operation, RequestStage::ResponseRead, &error, http_status)
            }
        }
    })?;
    let value: serde_json::Value = serde_json::from_str(&text).map_err(|_| status_error(status))?;
    if !status.is_success() {
        return Err(match qq_business_code(&value) {
            Some(code) => format!(
                "QQ 服务请求失败（错误码 {code}）：{}",
                qq_business_message(&value)
            ),
            None => status_error(status),
        });
    }
    Ok(value)
}

/// 解密扫码绑定返回的客户端密钥：Base64(IV 12 字节 ‖ 密文 ‖ GCM 标签 16 字节)，AES-256-GCM。
fn decrypt_qq_client_secret(encrypted: &str, key: &[u8; 32]) -> Result<String, String> {
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Key, Nonce};
    use base64::{engine::general_purpose::STANDARD, Engine};

    let raw = STANDARD
        .decode(encrypted)
        .map_err(|_| "QQ 登录返回的客户端密钥格式无效".to_string())?;
    if raw.len() <= 12 + 16 {
        return Err("QQ 登录返回的客户端密钥长度无效".to_string());
    }
    let (iv, rest) = raw.split_at(12);
    let (ciphertext, tag) = rest.split_at(rest.len() - 16);
    let mut combined = Vec::with_capacity(ciphertext.len() + tag.len());
    combined.extend_from_slice(ciphertext);
    combined.extend_from_slice(tag);
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key));
    let plaintext = cipher
        .decrypt(Nonce::from_slice(iv), combined.as_ref())
        .map_err(|_| "QQ 登录返回的客户端密钥无法解密".to_string())?;
    let secret = String::from_utf8(plaintext)
        .map_err(|_| "QQ 登录返回的客户端密钥编码无效".to_string())?
        .trim()
        .to_string();
    if secret.is_empty() {
        return Err("QQ 登录返回的客户端密钥为空".to_string());
    }
    Ok(secret)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QqBindStartResult {
    pub session_id: String,
    pub qr_url: String,
    /// 二维码图片（SVG data URL），由 Rust 侧生成，前端直接以 img 展示，避免引入前端二维码库
    pub qr_image: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QqBindPollResult {
    pub state: String,
    pub message: Option<String>,
    pub app_id: Option<String>,
    pub app_secret: Option<String>,
    pub user_openid: Option<String>,
}

fn qq_poll_result(state: &str, message: Option<String>) -> QqBindPollResult {
    QqBindPollResult {
        state: state.to_string(),
        message,
        app_id: None,
        app_secret: None,
        user_openid: None,
    }
}

fn remove_qq_bind_session(session_id: &str) {
    if let Ok(mut sessions) = QQ_BIND_SESSIONS.lock() {
        sessions.remove(session_id);
    }
}

/// 创建 QQ 扫码绑定任务，返回会话 id 与二维码页面地址（前端渲染二维码并轮询 qq_bind_poll）。
pub async fn qq_bind_start() -> Result<QqBindStartResult, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};

    let mut aes_key = [0u8; 32];
    getrandom::getrandom(&mut aes_key).map_err(|_| "无法生成绑定密钥".to_string())?;
    let value = qq_portal_request(
        NotificationOperation::QqBindStart,
        "/lite/create_bind_task",
        serde_json::json!({ "key": STANDARD.encode(aes_key) }),
        None,
    )
    .await?;
    if let Some(code) = qq_business_code(&value).filter(|code| *code != 0) {
        return Err(format!(
            "QQ 二维码创建失败（错误码 {code}）：{}",
            qq_business_message(&value)
        ));
    }
    let task_id = value
        .get("data")
        .and_then(|data| data.get("task_id"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "QQ 二维码响应缺少绑定任务".to_string())?
        .to_string();

    let mut id_bytes = [0u8; 16];
    getrandom::getrandom(&mut id_bytes).map_err(|_| "无法生成绑定会话".to_string())?;
    let session_id = id_bytes
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let qr_url = format!(
        "https://q.qq.com/qqbot/openclaw/connect.html?task_id={}&_wv=2",
        urlencoding::encode(&task_id)
    );
    let qr_image = qrcode::QrCode::new(qr_url.as_bytes())
        .map(|code| {
            code.render::<qrcode::render::svg::Color>()
                .min_dimensions(220, 220)
                .build()
        })
        .map(|svg| {
            format!(
                "data:image/svg+xml;base64,{}",
                STANDARD.encode(svg.as_bytes())
            )
        })
        .unwrap_or_default();
    // 单用户桌面端同一时刻只应有一个绑定流程：新建会话即作废全部旧会话，
    // 避免用户关掉设置页 / 反复点绑定后过期会话在内存中累积，也避免旧二维码被继续轮询。
    let mut sessions = QQ_BIND_SESSIONS
        .lock()
        .map_err(|_| "绑定会话锁定失败".to_string())?;
    sessions.clear();
    sessions.insert(
        session_id.clone(),
        QqBindSession {
            task_id,
            aes_key,
            created_at: Instant::now(),
            poll_error_log: Arc::new(Mutex::new(PollErrorLogThrottle::default())),
        },
    );
    drop(sessions);
    Ok(QqBindStartResult {
        session_id,
        qr_url,
        qr_image,
    })
}

/// 轮询扫码绑定结果。临时网络错误返回 waiting 让前端继续轮询；
/// state 为 bound 时一次性回传 appId / appSecret / userOpenid，由前端写入渠道配置。
pub async fn qq_bind_poll(session_id: String) -> Result<QqBindPollResult, String> {
    let (task_id, aes_key, poll_error_log) = {
        let mut sessions = QQ_BIND_SESSIONS
            .lock()
            .map_err(|_| "绑定会话锁定失败".to_string())?;
        match sessions.get(&session_id) {
            None => {
                return Ok(qq_poll_result(
                    "error",
                    Some("二维码登录会话不存在，请重新生成".to_string()),
                ));
            }
            Some(session) if session.created_at.elapsed() > QQ_BIND_TTL => {
                sessions.remove(&session_id);
                return Ok(qq_poll_result(
                    "expired",
                    Some("二维码已过期，请重新生成".to_string()),
                ));
            }
            Some(session) => (
                session.task_id.clone(),
                session.aes_key,
                Arc::clone(&session.poll_error_log),
            ),
        }
    };

    let value = match qq_portal_request(
        NotificationOperation::QqBindPoll,
        "/lite/poll_bind_result",
        serde_json::json!({ "task_id": task_id }),
        Some(Arc::clone(&poll_error_log)),
    )
    .await
    {
        Ok(value) => {
            // 本会话已恢复：下一次失败重新计数，避免限频把恢复后的首条错误吞掉。
            reset_poll_error_log_throttle(&poll_error_log);
            value
        }
        Err(error) => return Ok(qq_poll_result("waiting", Some(error))),
    };
    if let Some(code) = qq_business_code(&value).filter(|code| *code != 0) {
        return Ok(qq_poll_result(
            "error",
            Some(format!(
                "查询 QQ 登录状态失败（错误码 {code}）：{}",
                qq_business_message(&value)
            )),
        ));
    }
    let empty = serde_json::json!({});
    let data = value.get("data").unwrap_or(&empty);
    let status = data.get("status").and_then(|v| {
        v.as_i64()
            .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
    });
    match status {
        Some(2) => {
            let field = |name: &str| {
                data.get(name)
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            };
            let (Some(app_id), Some(encrypted_secret), Some(user_openid)) = (
                field("bot_appid"),
                field("bot_encrypt_secret"),
                field("user_openid"),
            ) else {
                remove_qq_bind_session(&session_id);
                return Ok(qq_poll_result(
                    "error",
                    Some("登录确认响应缺少 QQ 机器人凭据，请重新扫码".to_string()),
                ));
            };
            match decrypt_qq_client_secret(&encrypted_secret, &aes_key) {
                Ok(app_secret) => {
                    remove_qq_bind_session(&session_id);
                    Ok(QqBindPollResult {
                        state: "bound".to_string(),
                        message: None,
                        app_id: Some(app_id),
                        app_secret: Some(app_secret),
                        user_openid: Some(user_openid),
                    })
                }
                Err(error) => {
                    remove_qq_bind_session(&session_id);
                    Ok(qq_poll_result("error", Some(error)))
                }
            }
        }
        Some(1) => Ok(qq_poll_result("scanned", None)),
        Some(3) => {
            remove_qq_bind_session(&session_id);
            Ok(qq_poll_result(
                "expired",
                Some("二维码已过期，请重新生成".to_string()),
            ))
        }
        _ => Ok(qq_poll_result("waiting", None)),
    }
}

fn next_qq_msg_seq() -> u64 {
    (QQ_MSG_SEQ.fetch_add(1, Ordering::SeqCst) % 0xFFFF_FFFF) + 1
}

/// 换取并缓存 access_token（按 expires_in 缓存，提前 60 秒失效）。
async fn qq_access_token(
    client: &reqwest::Client,
    token_url: &str,
    app_id: &str,
    app_secret: &str,
) -> Result<String, String> {
    if let Ok(cache) = QQ_TOKEN_CACHE.lock() {
        if let Some((cached_app, token, expires_at)) = cache.as_ref() {
            if cached_app == app_id && *expires_at > Instant::now() + Duration::from_secs(60) {
                return Ok(token.clone());
            }
        }
    }
    let response = client
        .post(token_url)
        .header("User-Agent", QQ_USER_AGENT)
        .json(&serde_json::json!({ "appId": app_id, "clientSecret": app_secret }))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| {
            report_reqwest_error(
                NotificationOperation::QqToken,
                RequestStage::RequestSend,
                &error,
                error.status().map(|status| status.as_u16()),
            )
        })?;
    let status = response.status().as_u16();
    let value: serde_json::Value = response.json().await.map_err(|error| {
        report_reqwest_error(
            NotificationOperation::QqToken,
            RequestStage::ResponseRead,
            &error,
            Some(status),
        )
    })?;
    if let Some(token) = value
        .get("access_token")
        .and_then(|v| v.as_str())
        .filter(|t| !t.is_empty())
    {
        let expires_in = value
            .get("expires_in")
            .and_then(|v| v.as_u64().or_else(|| v.as_str()?.parse().ok()))
            .unwrap_or(7200);
        if let Ok(mut cache) = QQ_TOKEN_CACHE.lock() {
            *cache = Some((
                app_id.to_string(),
                token.to_string(),
                Instant::now()
                    .checked_add(Duration::from_secs(expires_in))
                    .unwrap_or_else(Instant::now),
            ));
        }
        return Ok(token.to_string());
    }
    Err("QQ 官方机器人获取 access_token 失败".into())
}

fn chunk_text(text: &str, limit: usize) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= limit {
        return vec![text.to_string()];
    }
    let mut chunks = Vec::new();
    let mut start = 0;
    while start < chars.len() {
        let mut end = (start + limit).min(chars.len());
        if end < chars.len() {
            if let Some(pos) = chars[start..end].iter().rposition(|&c| c == '\n') {
                if pos > limit / 2 {
                    end = start + pos + 1;
                }
            }
        }
        chunks.push(chars[start..end].iter().collect());
        start = end;
    }
    chunks
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum DeliveryStatus {
    Accepted,
    Failed,
    Partial,
    Unknown,
    NotAttempted,
}

#[derive(Clone, Copy, Debug, Default, Serialize)]
#[serde(rename_all = "snake_case")]
enum DeliveryPhase {
    #[default]
    Validation,
    Token,
    Connect,
    Send,
    Response,
    Finished,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum SegmentState {
    #[default]
    NotStarted,
    InFlight,
    Accepted,
    Rejected,
    Unknown,
}

#[derive(Clone, Copy, Debug, Default, Serialize)]
struct CurrentSegment {
    index: Option<usize>,
    state: SegmentState,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
enum DeliveryCode {
    InvalidConfig,
    InvalidUrl,
    ClientInit,
    TokenFailed,
    Deadline,
    RequestFailed,
    WebhookHttpError,
    QqRejected,
    QqResponseUnconfirmed,
    ResponseReadFailed,
    Interrupted,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelDeliveryResult {
    #[serde(flatten)]
    legacy: NotificationChannelResult,
    status: DeliveryStatus,
    phase: DeliveryPhase,
    accepted_segments: usize,
    total_segments: Option<usize>,
    current_segment: CurrentSegment,
    safe_error_code: Option<DeliveryCode>,
}

type Failure = (DeliveryCode, String);
type Deadline = tokio::time::Instant;
type Progress = Arc<Mutex<DeliveryProgress>>;

#[derive(Default)]
struct DeliveryProgress {
    phase: DeliveryPhase,
    accepted: usize,
    total: Option<usize>,
    segment: CurrentSegment,
    failure: Option<Failure>,
}

impl DeliveryProgress {
    fn prepare(&mut self, index: usize, phase: DeliveryPhase) {
        self.phase = phase;
        self.segment = CurrentSegment {
            index: Some(index),
            state: SegmentState::NotStarted,
        };
    }

    fn accept(&mut self) {
        self.accepted += 1;
        self.segment.state = SegmentState::Accepted;
        if self.total == Some(self.accepted) {
            self.phase = DeliveryPhase::Finished;
        }
    }

    fn snapshot(&self, config: &NotificationConfig, timed_out: bool) -> ChannelDeliveryResult {
        let mut current_segment = self.segment;
        let status = if current_segment.state == SegmentState::InFlight {
            current_segment.state = SegmentState::Unknown;
            DeliveryStatus::Unknown
        } else if self.total == Some(self.accepted) && self.accepted > 0 {
            DeliveryStatus::Accepted
        } else if self.accepted > 0 {
            DeliveryStatus::Partial
        } else if self
            .failure
            .as_ref()
            .is_some_and(|(code, _)| !matches!(code, DeliveryCode::Deadline))
        {
            DeliveryStatus::Failed
        } else {
            DeliveryStatus::NotAttempted
        };
        let error = match status {
            DeliveryStatus::Accepted => None,
            DeliveryStatus::Unknown => {
                Some("投递结果未知，请先确认是否收到，以免重复发送。".into())
            }
            DeliveryStatus::Partial => {
                let mut summary =
                    format!("部分受理（{} 段）。请先核对已收到的内容。", self.accepted);
                if let Some((DeliveryCode::QqRejected, detail)) = &self.failure {
                    summary.push_str(detail);
                }
                Some(summary)
            }
            DeliveryStatus::NotAttempted => Some("投递已截止或中止，尚未发起消息请求。".into()),
            DeliveryStatus::Failed => self.failure.as_ref().map(|(_, message)| message.clone()),
        };
        let safe_error_code = (status != DeliveryStatus::Accepted).then(|| {
            self.failure
                .as_ref()
                .map(|(code, _)| *code)
                .unwrap_or(if timed_out {
                    DeliveryCode::Deadline
                } else {
                    DeliveryCode::Interrupted
                })
        });
        ChannelDeliveryResult {
            legacy: NotificationChannelResult {
                id: config.id.clone(),
                kind: config.kind.clone(),
                success: status == DeliveryStatus::Accepted,
                error,
            },
            status,
            phase: self.phase,
            accepted_segments: self.accepted,
            total_segments: self.total,
            current_segment,
            safe_error_code,
        }
    }
}

async fn before_deadline<F: std::future::Future>(
    deadline: Deadline,
    future: F,
) -> Result<F::Output, Failure> {
    let timeout = || (DeliveryCode::Deadline, "通知投递超时".to_string());
    if Deadline::now() >= deadline {
        return Err(timeout());
    }
    let result = tokio::time::timeout_at(deadline, future).await;
    if Deadline::now() >= deadline {
        return Err(timeout());
    }
    result.map_err(|_| timeout())
}

fn request_deadline(deadline: Deadline) -> Deadline {
    deadline.min(Deadline::now() + Duration::from_secs(CHANNEL_TIMEOUT_SECS))
}

async fn send_request(
    operation: NotificationOperation,
    client: &reqwest::Client,
    request: reqwest::Request,
    deadline: Deadline,
    progress: &Progress,
) -> Result<reqwest::Response, Failure> {
    before_deadline(deadline, async {
        {
            let mut progress = progress.lock().unwrap();
            progress.phase = DeliveryPhase::Send;
            progress.segment.state = SegmentState::InFlight;
        }
        client.execute(request).await
    })
    .await?
    .map_err(|error| {
        report_reqwest_error(operation, RequestStage::RequestSend, &error, None);
        (DeliveryCode::RequestFailed, "消息请求结果未知".into())
    })
}

async fn send_webhook(
    config: &NotificationConfig,
    title: &str,
    content: &str,
    deadline: Deadline,
    progress: &Progress,
) -> Result<(), Failure> {
    let operation = if config.kind == "legacyWebhook" {
        NotificationOperation::LegacyWebhook
    } else {
        NotificationOperation::CustomWebhook
    };
    let client = reqwest::Client::builder().build().map_err(|error| {
        (
            DeliveryCode::ClientInit,
            report_reqwest_error(operation, RequestStage::ClientBuild, &error, None),
        )
    })?;
    let url = config.url.as_deref().unwrap_or("").trim();
    let request = if config.kind == "legacyWebhook" {
        let url = url
            .replace("{title}", &urlencoding::encode(title))
            .replace("{content}", &urlencoding::encode(content));
        ensure_http_url(&url).map_err(|error| (DeliveryCode::InvalidUrl, error))?;
        let url_bytes = reqwest::Url::parse(&url).map_or(url.len(), |parsed| parsed.as_str().len());
        if url_bytes > 2_000 {
            log::warn!(
                "notification operation=legacy_webhook url_bytes={} above_4096={}",
                url_bytes,
                url_bytes > 4_096
            );
        }
        client.get(url).build().map_err(|_| "推送地址无效".into())
    } else {
        ensure_http_url(url).map_err(|error| (DeliveryCode::InvalidUrl, error))?;
        custom_webhook_request(&client, config, title, content)
    }
    .map_err(|error| (DeliveryCode::InvalidConfig, error))?;
    {
        let mut progress = progress.lock().unwrap();
        progress.total = Some(1);
        progress.prepare(1, DeliveryPhase::Connect);
    }
    let response = send_request(
        operation,
        &client,
        request,
        request_deadline(deadline),
        progress,
    )
    .await?;
    let mut progress = progress.lock().unwrap();
    progress.phase = DeliveryPhase::Response;
    if response.status().is_success() {
        progress.accept();
        Ok(())
    } else {
        progress.segment.state = SegmentState::Rejected;
        // A Webhook rejection is scoped to HTTP status, independently of downstream delivery.
        let failure = (
            DeliveryCode::WebhookHttpError,
            status_error(response.status()),
        );
        progress.failure = Some(failure);
        Ok(())
    }
}

#[derive(Clone, Copy)]
struct QqService<'a> {
    token_url: &'a str,
    api_url: &'a str,
}

const QQ_SERVICE: QqService<'static> = QqService {
    token_url: QQ_TOKEN_URL,
    api_url: QQ_API_BASE_URL,
};

// Named fields reject duplicate receipt keys. Missing error codes are equivalent to zero,
// while an explicitly supplied null or other malformed value leaves delivery unconfirmed.
#[derive(Deserialize)]
struct QqReceipt {
    id: Option<serde_json::Value>,
    timestamp: Option<serde_json::Value>,
    #[serde(default = "zero_qq_code")]
    code: serde_json::Value,
    #[serde(default = "zero_qq_code")]
    retcode: serde_json::Value,
    #[serde(default = "zero_qq_code")]
    errcode: serde_json::Value,
    #[serde(default = "zero_qq_code")]
    errno: serde_json::Value,
}

fn zero_qq_code() -> serde_json::Value {
    0.into()
}

impl QqReceipt {
    fn codes(&self) -> [&serde_json::Value; 4] {
        [&self.code, &self.retcode, &self.errcode, &self.errno]
    }

    fn confirms_acceptance(&self) -> bool {
        self.has_message_id()
            && self.timestamp.as_ref().is_some_and(|time| {
                time.is_i64() || time.as_str().is_some_and(|time| !time.trim().is_empty())
            })
            && self
                .codes()
                .iter()
                .all(|code| code.as_i64() == Some(0) || code.as_str() == Some("0"))
    }

    fn has_message_id(&self) -> bool {
        self.id
            .as_ref()
            .and_then(serde_json::Value::as_str)
            .is_some_and(|id| !id.trim().is_empty())
    }

    fn rejection_code(&self) -> Option<i64> {
        let code = self
            .codes()
            .into_iter()
            .filter_map(parse_qq_receipt_code)
            .find(|code| *code != 0)?;
        (!self.has_message_id()
            && self.codes().into_iter().all(|value| {
                parse_qq_receipt_code(value).is_some_and(|value| value == 0 || value == code)
            }))
        .then_some(code)
    }

    fn rejects_token(&self) -> bool {
        self.codes().into_iter().any(|code| {
            matches!(
                parse_qq_receipt_code(code),
                Some(401 | 401001 | 11200 | 11201)
            )
        })
    }
}

fn parse_qq_receipt_code(value: &serde_json::Value) -> Option<i64> {
    value.as_i64().or_else(|| value.as_str()?.parse().ok())
}

fn invalidate_qq_token(app_id: &str, token: &str) {
    if let Ok(mut cache) = QQ_TOKEN_CACHE.lock() {
        if cache
            .as_ref()
            .is_some_and(|(app, cached, _)| app == app_id && cached == token)
        {
            *cache = None;
        }
    }
}

// Local UTF-16 budget, independent of the plain text limit. Keep complete
// lines together so inline formatting and escape sequences never span requests.
const QQ_MARKDOWN_LIMIT: usize = 1800;

fn markdown_chunks(body: &str) -> Result<Vec<String>, Failure> {
    let mut chunks = split_markdown_lines(body, QQ_MARKDOWN_LIMIT)?;
    if chunks.len() == 1 {
        return Ok(chunks);
    }

    // Reserve the longest prefix before sending anything. Repacking can
    // increase the total across a digit boundary (e.g. 9 -> 10).
    let prefix = |index, total| format!("（{index}/{total}）  \n");
    loop {
        let total = chunks.len();
        let reserved = prefix(total, total).encode_utf16().count();
        chunks = split_markdown_lines(body, QQ_MARKDOWN_LIMIT - reserved)?;
        let total = chunks.len();
        if prefix(total, total).encode_utf16().count() <= reserved {
            for (index, chunk) in chunks.iter_mut().enumerate() {
                chunk.insert_str(0, &prefix(index + 1, total));
            }
            return Ok(chunks);
        }
    }
}

fn split_markdown_lines(body: &str, budget: usize) -> Result<Vec<String>, Failure> {
    let mut chunks = Vec::new();
    let mut chunk = String::new();
    let mut used = 0;
    let mut paragraph = false;
    for line in body.lines() {
        if line.is_empty() {
            paragraph = true;
            continue;
        }
        let size = line.encode_utf16().count();
        if size > budget {
            return Err((DeliveryCode::InvalidConfig, "QQ Markdown 单行过长".into()));
        }
        // Keep a paragraph break only when both lines fit in this message.
        let separator = if paragraph { "\n\n" } else { "  \n" };
        if !chunk.is_empty() {
            if used + separator.len() + size > budget {
                chunks.push(std::mem::take(&mut chunk));
                used = 0;
            } else {
                chunk.push_str(separator);
                used += separator.len();
            }
        }
        chunk.push_str(line);
        used += size;
        paragraph = false;
    }
    if chunk.is_empty() {
        return Err((DeliveryCode::InvalidConfig, "QQ Markdown 内容为空".into()));
    }
    chunks.push(chunk);
    Ok(chunks)
}

fn qq_payload(markdown: bool, text: String) -> serde_json::Value {
    let seq = next_qq_msg_seq();
    if markdown {
        serde_json::json!({"markdown": {"content": text}, "msg_type": 2, "msg_seq": seq})
    } else {
        serde_json::json!({"content": text, "msg_type": 0, "msg_seq": seq})
    }
}

async fn send_qq_bot(
    config: &NotificationConfig,
    title: &str,
    content: &str,
    deadline: Deadline,
    progress: &Progress,
    service: QqService<'_>,
) -> Result<(), Failure> {
    let app_id = config.app_id.as_deref().unwrap_or("").trim();
    let secret = config.app_secret.as_deref().unwrap_or("").trim();
    let openid = config.user_openid.as_deref().unwrap_or("").trim();
    if app_id.is_empty() || secret.is_empty() || openid.is_empty() {
        return Err((
            DeliveryCode::InvalidConfig,
            "QQ 机器人尚未绑定，请先扫码绑定".into(),
        ));
    }
    let client = reqwest::Client::builder()
        .retry(reqwest::retry::never())
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| {
            (
                DeliveryCode::ClientInit,
                report_reqwest_error(
                    NotificationOperation::QqSend,
                    RequestStage::ClientBuild,
                    &error,
                    None,
                ),
            )
        })?;
    let markdown = config.format.as_deref() == Some("markdown");
    let chunks = if markdown {
        markdown_chunks(config.qq_markdown.as_deref().unwrap_or_default())?
    } else {
        chunk_text(&format!("{title}\n{content}"), QQ_TEXT_CHUNK_LIMIT - 16)
    };
    let total = chunks.len();
    progress.lock().unwrap().total = Some(total);
    let url = format!(
        "{}/v2/users/{}/messages",
        service.api_url,
        urlencoding::encode(openid)
    );
    for (offset, chunk) in chunks.into_iter().enumerate() {
        let index = offset + 1;
        progress
            .lock()
            .unwrap()
            .prepare(index, DeliveryPhase::Token);
        let token = before_deadline(
            request_deadline(deadline),
            qq_access_token(&client, service.token_url, app_id, secret),
        )
        .await?
        .map_err(|_| {
            (
                DeliveryCode::TokenFailed,
                "无法获取 QQ 令牌，请检查绑定和网络".into(),
            )
        })?;
        let text = if !markdown && total > 1 {
            format!("[{index}/{total}]\n{chunk}")
        } else {
            chunk
        };
        let request = client
            .post(&url)
            .header("Authorization", format!("QQBot {token}"))
            .header("X-Union-Appid", app_id)
            .header("User-Agent", QQ_USER_AGENT)
            .json(&qq_payload(markdown, text))
            .build()
            .map_err(|_| (DeliveryCode::InvalidConfig, "QQ 请求配置无效".into()))?;
        progress.lock().unwrap().phase = DeliveryPhase::Connect;
        let request_end = request_deadline(deadline);
        let response = send_request(
            NotificationOperation::QqSend,
            &client,
            request,
            request_end,
            progress,
        )
        .await?;
        progress.lock().unwrap().phase = DeliveryPhase::Response;
        let status = response.status();
        if matches!(
            status,
            reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN
        ) {
            invalidate_qq_token(app_id, &token);
        }
        let body = before_deadline(request_end, response.bytes())
            .await?
            .map_err(|error| {
                report_reqwest_error(
                    NotificationOperation::QqSend,
                    RequestStage::ResponseRead,
                    &error,
                    Some(status.as_u16()),
                );
                (DeliveryCode::ResponseReadFailed, "无法读取 QQ 响应".into())
            })?;
        let receipt = std::str::from_utf8(&body)
            .ok()
            .filter(|text| text.trim_start().starts_with('{'))
            .and_then(|text| serde_json::from_str::<QqReceipt>(text).ok());
        if receipt.as_ref().is_some_and(QqReceipt::rejects_token) {
            invalidate_qq_token(app_id, &token);
        }
        if !status.is_success() || !receipt.as_ref().is_some_and(QqReceipt::confirms_acceptance) {
            let qq_code = receipt.as_ref().and_then(|receipt| {
                receipt
                    .codes()
                    .into_iter()
                    .filter_map(parse_qq_receipt_code)
                    .find(|code| *code != 0)
            });
            log::warn!(
                "QQ 投递未确认 http_status={} qq_code={qq_code:?}",
                status.as_u16()
            );
            if status.is_success() || status.is_client_error() {
                let rejection = match receipt.as_ref().and_then(QqReceipt::rejection_code) {
                    Some(40054004) => Some("QQ 拒收通知，请先在 QQ 中添加机器人为好友。"),
                    Some(401 | 401001 | 11200 | 11201) => {
                        Some("QQ 拒收通知，机器人令牌无效。若再次失败，请检查扫码绑定。")
                    }
                    _ => None,
                };
                if let Some(detail) = rejection {
                    progress.lock().unwrap().segment.state = SegmentState::Rejected;
                    return Err((DeliveryCode::QqRejected, detail.into()));
                }
            }
            return Err((
                DeliveryCode::QqResponseUnconfirmed,
                "未能确认 QQ 已受理".into(),
            ));
        }
        progress.lock().unwrap().accept();
    }
    Ok(())
}

async fn send_one(
    config: &NotificationConfig,
    title: &str,
    content: &str,
    deadline: Deadline,
    progress: &Progress,
) {
    let started = Deadline::now();
    let result = if started >= deadline {
        Err((DeliveryCode::Deadline, "通知发送总超时".into()))
    } else {
        match config.kind.as_str() {
            "qqBot" => {
                send_qq_bot(
                    config,
                    title,
                    content,
                    deadline.min(started + Duration::from_secs(QQ_SEND_DEADLINE_SECS)),
                    progress,
                    QQ_SERVICE,
                )
                .await
            }
            "customWebhook" | "legacyWebhook" => {
                send_webhook(config, title, content, deadline, progress).await
            }
            _ => Err((DeliveryCode::InvalidConfig, "不支持的通知渠道类型".into())),
        }
    };
    if let Err(failure) = result {
        progress.lock().unwrap().failure = Some(failure);
    }
}

/// 向全部已配置渠道并发发送一条通知，逐渠道按配置顺序返回结果。
/// 单渠道失败不影响其他渠道；整批受总超时约束：各渠道在 JoinSet 中并发，
/// 到期后 shutdown 统一取消未完成的任务（不会在后台继续发送），汇总各渠道投递进度。
async fn deliver_batch(
    configs: Vec<NotificationConfig>,
    title: String,
    content: String,
    deadline: Deadline,
) -> Vec<ChannelDeliveryResult> {
    let started = Deadline::now();
    let (title, content) = (Arc::new(title), Arc::new(content));
    let mut tasks = tokio::task::JoinSet::new();
    let entries: Vec<_> = configs
        .into_iter()
        .map(|config| {
            let progress = Progress::default();
            let (task_config, task_progress) = (config.clone(), progress.clone());
            let (title, content) = (title.clone(), content.clone());
            tasks.spawn(async move {
                send_one(&task_config, &title, &content, deadline, &task_progress).await
            });
            (config, progress)
        })
        .collect();
    let timed_out = before_deadline(deadline, async {
        while tasks.join_next().await.is_some() {}
    })
    .await
    .is_err();
    if timed_out {
        tasks.shutdown().await;
    }
    entries.into_iter().enumerate().map(|(index, (config, progress))| {
        let progress = progress.lock().unwrap_or_else(|error| error.into_inner());
        let result = progress.snapshot(&config, timed_out);
        log::debug!("notification_delivery channel_index={} phase={:?} elapsed_ms={} accepted_segments={} total_segments={:?} safe_error_code={:?}",
            index, result.phase, started.elapsed().as_millis(), result.accepted_segments, result.total_segments, result.safe_error_code);
        result
    }).collect()
}

pub async fn send_external_notifications_v2(
    configs: Vec<NotificationConfig>,
    title: String,
    content: String,
) -> Vec<ChannelDeliveryResult> {
    let deadline = Deadline::now() + Duration::from_secs(TOTAL_TIMEOUT_SECS);
    deliver_batch(configs, title, content, deadline).await
}
pub async fn send_external_notifications(
    configs: Vec<NotificationConfig>,
    title: String,
    content: String,
) -> Vec<NotificationChannelResult> {
    send_external_notifications_v2(configs, title, content)
        .await
        .into_iter()
        .map(|result| result.legacy)
        .collect()
}

/// 测试发送单个渠道（设置页「发送测试」按钮，使用当前卡片上编辑中的配置）
async fn deliver_test(
    config: NotificationConfig,
    title: String,
    content: String,
) -> ChannelDeliveryResult {
    send_external_notifications_v2(vec![config], title, content)
        .await
        .pop()
        .expect("one configured channel")
}

pub async fn test_external_notification_v2(
    config: NotificationConfig,
    locale: Option<String>,
) -> ChannelDeliveryResult {
    let mut config = config;
    let (title, content) = test_message(&mut config, locale.as_deref());
    deliver_test(config, title, content).await
}

fn test_message(config: &mut NotificationConfig, locale: Option<&str>) -> (String, String) {
    let (title, content) = match locale {
        Some("en-US") => (
            "Test notification",
            "This sample notification checks delivery for the current channel.",
        ),
        Some("ja-JP") => (
            "テスト通知",
            "この通知は現在のチャネルの配信を確認するためのテストです。",
        ),
        Some("ko-KR") => (
            "테스트 알림",
            "현재 채널의 알림 전송을 확인하는 테스트 메시지입니다.",
        ),
        Some("zh-TW") => ("測試通知", "這是一條示意通知，用於檢查目前管道的投遞狀態。"),
        _ => ("测试通知", "这是一条示意通知，用于检查当前渠道的投递状态。"),
    };
    let separator = match locale {
        Some("en-US" | "ko-KR") => ": ",
        _ => "：",
    };
    let title = format!("{}{separator}{title}", chrono::Local::now().format("%m-%d"));
    let sign_off = match locale {
        Some("en-US") => "Regards, MaaPetit",
        Some("ja-JP") => "MaaPetit より",
        Some("ko-KR") => "MaaPetit 드림",
        _ => "MaaPetit敬上",
    };
    if config.kind == "qqBot" && config.format.as_deref() == Some("markdown") {
        let sample = match locale {
            Some("en-US") => "🎣 Fishing summary\n⏱️ Duration 10 min\n1 session · 12 casts · 8 caught · 2 escaped · 2 timed out\n🟨Gold 1 · 🟪Purple 2 · Gold edge 1 · New 1\nRare catches · 🟨Gold ×1 · 🟪Purple ×2\nStop reason · Completed",
            Some("zh-TW") => "🎣 釣魚小結\n⏱️ 釣魚用時 10 分鐘\n1 場 · 拋竿 12 · 漁獲 8 · 逃脫 2 · 超時 2\n🟨金色 1 · 🟪紫色 2 · 金邊 1 · 新魚種 1\n稀有漁獲 · 🟨金色 ×1 · 🟪紫色 ×2\n停止原因 · 已完成",
            Some("ja-JP") => "🎣 釣りのまとめ\n⏱️ 釣り時間 10 分\n1 回 · 投げ 12 · 釣果 8 · 逃げ 2 · 時間切れ 2\n🟨金 1 · 🟪紫 2 · 金枠 1 · 新種 1\nレア釣果 · 🟨金 ×1 · 🟪紫 ×2\n終了理由 · 完了",
            Some("ko-KR") => "🎣 낚시 요약\n⏱️ 낚시 시간 10분\n1회 · 투척 12 · 어획 8 · 도주 2 · 시간 초과 2\n🟨금색 1 · 🟪보라색 2 · 금테 1 · 신규 1\n희귀 어획 · 🟨금색 ×1 · 🟪보라색 ×2\n종료 사유 · 완료",
            _ => "🎣 钓鱼小结\n⏱️ 钓鱼用时 10 分钟\n1 场 · 抛竿 12 · 渔获 8 · 逃脱 2 · 超时 2\n🟨金色 1 · 🟪紫色 2 · 金边 1 · 新鱼种 1\n稀有渔获 · 🟨金色 ×1 · 🟪紫色 ×2\n停止原因 · 已完成",
        };
        config.qq_markdown = Some(format!("**{title}**\n\n{sample}\n\n{sign_off}"));
    }
    (title, format!("{content}\n\n{sign_off}"))
}
pub async fn test_external_notification(
    config: NotificationConfig,
    title: String,
    content: String,
) -> Result<(), String> {
    deliver_test(config, title, content)
        .await
        .legacy
        .error
        .map_or(Ok(()), Err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_test_notifications_keep_the_source_in_every_locale() {
        for locale in ["zh-CN", "zh-TW", "en-US", "ja-JP", "ko-KR"] {
            for kind in ["legacyWebhook", "customWebhook", "qqBot"] {
                let mut config = delivery_config(kind);
                let before = chrono::Local::now().format("%m-%d").to_string();
                let (title, body) = test_message(&mut config, Some(locale));
                let after = chrono::Local::now().format("%m-%d").to_string();
                assert!(title.starts_with(&before) || title.starts_with(&after));
                assert!(body.contains("MaaPetit"));
                assert!(config.qq_markdown.is_none());
            }
        }
    }

    #[test]
    fn markdown_keeps_paragraphs_inside_messages_only() {
        let body = "\n标题\n\n🎣 钓鱼小结\n用时\n\nMaaPetit敬上\n";
        assert_eq!(
            markdown_chunks(body).unwrap(),
            ["标题\n\n🎣 钓鱼小结  \n用时\n\nMaaPetit敬上"]
        );
        let full = "x".repeat(1800);
        assert_eq!(markdown_chunks(&full).unwrap(), [full.as_str()]);
        assert!(markdown_chunks(&format!("{full}\n\n🎣 钓鱼小结")).is_err());
        let first = "🐟".repeat(896);
        let chunks = markdown_chunks(&format!("{first}\n\n🎣 钓鱼小结")).unwrap();
        assert_eq!(
            chunks,
            [
                format!("（1/2）  \n{first}"),
                "（2/2）  \n🎣 钓鱼小结".into()
            ]
        );
        assert_eq!(
            markdown_chunks(&format!("{}\n\nA", "x".repeat(1797)))
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn qq_formats_and_line_boundaries() {
        let plain = qq_payload(false, "test".into());
        assert_eq!(plain["msg_type"], 0);
        assert_eq!(plain["content"], "test");
        assert!(plain.get("markdown").is_none());
        let body = format!("**{}**\n{}", "🐟".repeat(800), "x".repeat(201));
        let chunks = markdown_chunks(&body).unwrap();
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0], format!("（1/2）  \n**{}**", "🐟".repeat(800)));
        assert_eq!(chunks[1], format!("（2/2）  \n{}", "x".repeat(201)));
        let md = qq_payload(true, chunks[0].clone());
        assert_eq!(md["msg_type"], 2);
        assert_eq!(md["markdown"]["content"], chunks[0]);
        assert!(md.get("content").is_none());
        assert!(markdown_chunks(&"🐟".repeat(901)).is_err());
    }

    #[test]
    fn markdown_recounts_prefixes_when_nine_segments_become_ten() {
        let mut lines = vec!["🐟".repeat(895); 8];
        lines.extend(["a".repeat(900), "b".repeat(897)]);
        let body = lines.join("\n");
        assert_eq!(
            split_markdown_lines(&body, QQ_MARKDOWN_LIMIT)
                .unwrap()
                .len(),
            9
        );
        let chunks = markdown_chunks(&body).unwrap();
        assert_eq!(chunks.len(), 10);
        for (i, chunk) in chunks.iter().enumerate() {
            assert!(chunk.encode_utf16().count() <= QQ_MARKDOWN_LIMIT);
            assert_eq!(*chunk, format!("（{}/10）  \n{}", i + 1, lines[i]));
        }
    }

    fn delivery_config(kind: &str) -> NotificationConfig {
        serde_json::from_value(serde_json::json!({ "id": "channel", "type": kind })).unwrap()
    }

    #[test]
    fn delivery_snapshot_keeps_legacy_shape_and_prioritizes_in_flight() {
        let config = delivery_config("qqBot");
        let mut progress = DeliveryProgress {
            total: Some(2),
            ..Default::default()
        };
        progress.prepare(1, DeliveryPhase::Response);
        progress.accept();
        progress.prepare(2, DeliveryPhase::Token);
        assert_eq!(
            progress.snapshot(&config, true).status,
            DeliveryStatus::Partial
        );

        progress.phase = DeliveryPhase::Send;
        progress.segment.state = SegmentState::InFlight;
        let result = progress.snapshot(&config, true);
        assert_eq!(result.status, DeliveryStatus::Unknown);
        assert_eq!(result.accepted_segments, 1);
        assert_eq!(result.current_segment.state, SegmentState::Unknown);
        assert_eq!(
            serde_json::to_value(&result.legacy).unwrap(),
            serde_json::json!({
                "id": "channel", "type": "qqBot", "success": false,
                "error": "投递结果未知，请先确认是否收到，以免重复发送。"
            })
        );
        let wire = serde_json::to_value(&result).unwrap();
        assert_eq!(wire["acceptedSegments"], 1);
        assert_eq!(wire["totalSegments"], 2);
        assert_eq!(
            wire["currentSegment"],
            serde_json::json!({ "index": 2, "state": "unknown" })
        );
        assert_eq!(wire["safeErrorCode"], "deadline");

        progress.accept();
        assert_eq!(
            progress.snapshot(&config, true).status,
            DeliveryStatus::Accepted
        );
    }

    #[test]
    fn expired_deadline_never_polls_a_request() {
        run_async(async {
            let result =
                before_deadline(Deadline::now(), async { panic!("expired request started") }).await;
            assert!(matches!(result, Err((DeliveryCode::Deadline, _))));
            let result = deliver_batch(
                vec![delivery_config("qqBot")],
                "test".into(),
                "test".into(),
                Deadline::now(),
            )
            .await;
            assert_eq!(result[0].status, DeliveryStatus::NotAttempted);
        });
    }

    #[test]
    fn validates_channel_config_before_sending() {
        run_async(async {
            let mut webhook = delivery_config("legacyWebhook");
            webhook.url = Some("http://".into());
            let results = send_external_notifications_v2(
                vec![delivery_config("qqBot"), webhook],
                "test".into(),
                "test".into(),
            )
            .await;
            for result in &results {
                assert_eq!(result.status, DeliveryStatus::Failed);
                assert!(matches!(result.phase, DeliveryPhase::Validation));
            }
            assert!(matches!(
                results[0].safe_error_code,
                Some(DeliveryCode::InvalidConfig)
            ));
            assert!(matches!(
                results[1].safe_error_code,
                Some(DeliveryCode::InvalidUrl)
            ));
        });
    }

    #[test]
    fn qq_mock_covers_receipt_and_stops_on_ambiguous_response() {
        use std::io::Write;
        let cases: &[(&str, u16, &[u8], DeliveryStatus)] = &[
            (
                "receipt",
                200,
                br#"{"id":"mock-id","timestamp":"1710000000"}"#,
                DeliveryStatus::Accepted,
            ),
            ("empty", 200, b"", DeliveryStatus::Unknown),
            ("invalid", 200, b"invalid JSON", DeliveryStatus::Unknown),
            (
                "missing",
                200,
                br#"{"timestamp":1710000000}"#,
                DeliveryStatus::Unknown,
            ),
            ("auth", 401, br#"{"code":11200}"#, DeliveryStatus::Failed),
            ("forbidden", 403, b"", DeliveryStatus::Unknown),
            (
                "auth_with_invalid_id",
                200,
                br#"{"id":123,"code":"11201"}"#,
                DeliveryStatus::Failed,
            ),
            (
                "friend",
                400,
                br#"{"code":40054004}"#,
                DeliveryStatus::Failed,
            ),
            (
                "friend_after_receipt",
                400,
                br#"{"code":40054004}"#,
                DeliveryStatus::Partial,
            ),
            (
                "conflicting_code",
                200,
                br#"{"id":"mock-id","timestamp":"1710000000","code":0,"retcode":11200}"#,
                DeliveryStatus::Unknown,
            ),
            (
                "malformed_code",
                200,
                br#"{"id":"mock-id","timestamp":"1710000000","code":{}}"#,
                DeliveryStatus::Unknown,
            ),
            (
                "duplicate_code",
                200,
                br#"{"id":"mock-id","timestamp":"1710000000","code":11200,"code":0}"#,
                DeliveryStatus::Unknown,
            ),
            (
                "invalid_utf8",
                200,
                b"{\"id\":\"\xff\",\"timestamp\":\"1710000000\"}",
                DeliveryStatus::Unknown,
            ),
            ("url", 400, br#"{"code":40054010}"#, DeliveryStatus::Unknown),
            ("token_failure", 403, b"", DeliveryStatus::Failed),
        ];
        for (markdown, &(case, status, body, expected)) in [false, true]
            .into_iter()
            .flat_map(|md| cases.iter().map(move |case| (md, case)))
        {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let server = std::thread::spawn(move || {
                let mut token =
                    accept_with_timeout(listener.try_clone().unwrap()).expect("token request");
                assert!(read_full_http_request(&mut token).starts_with(b"POST /token "));
                let (token_status, token_body) = if case == "token_failure" {
                    (403, "{}")
                } else {
                    (200, r#"{"access_token":"mock-token","expires_in":3600}"#)
                };
                write!(token, "HTTP/1.1 {token_status} Mock\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{token_body}", token_body.len()).unwrap();
                drop(token);

                let requests = match expected {
                    DeliveryStatus::Accepted | DeliveryStatus::Partial => 2,
                    _ if case == "token_failure" => 0,
                    _ => 1,
                };
                for index in 0..requests {
                    let mut request = accept_with_timeout(listener.try_clone().unwrap())
                        .expect("message request");
                    let message = read_full_http_request(&mut request);
                    assert!(message.starts_with(b"POST /v2/users/mock-user/messages "));
                    let raw = std::str::from_utf8(&message)
                        .unwrap()
                        .split_once("\r\n\r\n")
                        .unwrap()
                        .1;
                    let payload: serde_json::Value = serde_json::from_str(raw).unwrap();
                    assert_eq!(payload["msg_type"], if markdown { 2 } else { 0 });
                    if markdown {
                        let text = payload["markdown"]["content"].as_str().unwrap();
                        assert!(text.encode_utf16().count() <= QQ_MARKDOWN_LIMIT);
                        assert!(text.ends_with(if index == 0 { "first" } else { "second" }));
                        assert!(payload.get("content").is_none());
                    }
                    let (status, body) = if case == "friend_after_receipt" && index == 0 {
                        (
                            200,
                            br#"{"id":"mock-id","timestamp":"1710000000"}"#.as_slice(),
                        )
                    } else {
                        (status, body)
                    };
                    write!(
                        request,
                        "HTTP/1.1 {status} Mock\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    )
                    .unwrap();
                    request.write_all(body).unwrap();
                }
                listener.set_nonblocking(true).unwrap();
                (listener, case)
            });
            let service = QqService {
                token_url: &format!("{url}/token"),
                api_url: &url,
            };
            let config = NotificationConfig {
                format: markdown.then(|| "markdown".into()),
                qq_markdown: markdown.then(|| format!("{}first\nsecond", "x".repeat(1787))),
                app_id: Some(format!("mock-{case}-{markdown}")),
                app_secret: Some("mock-secret".into()),
                user_openid: Some("mock-user".into()),
                ..delivery_config("qqBot")
            };
            let long_message = "a".repeat(QQ_TEXT_CHUNK_LIMIT + 1);
            // A confirmed receipt advances the batch; ambiguity stops replay and the next segment.
            let content = long_message.as_str();
            let progress = Progress::default();
            run_async(async {
                let failure = send_qq_bot(
                    &config,
                    "test",
                    content,
                    Deadline::now() + Duration::from_secs(3),
                    &progress,
                    service,
                )
                .await
                .err();
                progress.lock().unwrap().failure = failure;
            });
            let (listener, case) = server.join().unwrap();
            assert!(
                matches!(listener.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock)
            );
            let result = progress.lock().unwrap().snapshot(&config, false);
            assert_eq!(result.status, expected, "{case}");
            if matches!(case, "friend" | "friend_after_receipt") {
                assert_eq!(result.current_segment.state, SegmentState::Rejected);
                assert!(result.legacy.error.unwrap().contains("添加机器人为好友"));
                assert!(matches!(
                    result.safe_error_code,
                    Some(DeliveryCode::QqRejected)
                ));
            }
            if matches!(
                case,
                "auth" | "auth_with_invalid_id" | "conflicting_code" | "forbidden"
            ) {
                assert!(QQ_TOKEN_CACHE
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_none_or(|(app, _, _)| { Some(app.as_str()) != config.app_id.as_deref() }));
            }
        }
    }

    #[test]
    fn token_deadline_leaves_message_unattempted() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            use std::io::Read;
            let mut socket =
                accept_with_timeout(listener.try_clone().unwrap()).expect("token request");
            assert!(read_full_http_request(&mut socket).starts_with(b"POST /token "));
            socket.set_nonblocking(false).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            assert_eq!(
                socket.read(&mut [0]).unwrap(),
                0,
                "deadline closes token request"
            );
            listener.set_nonblocking(true).unwrap();
            assert!(
                matches!(listener.accept(), Err(err) if err.kind() == std::io::ErrorKind::WouldBlock)
            );
        });
        let config = NotificationConfig {
            app_id: Some("mock-token-timeout".into()),
            app_secret: Some("mock-secret".into()),
            user_openid: Some("mock-user".into()),
            ..delivery_config("qqBot")
        };
        let progress = Progress::default();
        run_async(async {
            let service = QqService {
                token_url: &format!("{url}/token"),
                api_url: &url,
            };
            let failure = send_qq_bot(
                &config,
                "test",
                "test",
                Deadline::now() + Duration::from_secs(1),
                &progress,
                service,
            )
            .await
            .err();
            progress.lock().unwrap().failure = failure;
        });
        server.join().unwrap();
        let result = progress.lock().unwrap().snapshot(&config, false);
        assert_eq!(result.status, DeliveryStatus::NotAttempted);
        assert!(matches!(result.phase, DeliveryPhase::Token));
        assert!(matches!(
            result.safe_error_code,
            Some(DeliveryCode::Deadline)
        ));
    }

    #[test]
    fn batch_deadline_keeps_completed_webhook_and_drops_in_flight_request() {
        use std::io::{Read, Write};
        let slow = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let fast = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let configs = [&slow, &fast].map(|socket| NotificationConfig {
            url: Some(format!(
                "http://{}/?title={{title}}&content={{content}}",
                socket.local_addr().unwrap()
            )),
            ..delivery_config("legacyWebhook")
        });
        let slow_server = std::thread::spawn(move || {
            let mut socket = accept_with_timeout(slow).expect("slow webhook request");
            assert!(
                read_full_http_request(&mut socket).starts_with(b"GET /?title=test&content=a%20b ")
            );
            socket.set_nonblocking(false).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            assert_eq!(
                socket.read(&mut [0]).unwrap(),
                0,
                "batch must drop the pending request"
            );
        });
        let fast_server = std::thread::spawn(move || {
            let mut socket = accept_with_timeout(fast).expect("fast webhook request");
            read_full_http_request(&mut socket);
            socket
                .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                .unwrap();
        });
        let results = run_async(async {
            deliver_batch(
                configs.into(),
                "test".into(),
                "a b".into(),
                Deadline::now() + Duration::from_secs(1),
            )
            .await
        });
        slow_server.join().unwrap();
        fast_server.join().unwrap();
        assert_eq!(results[0].status, DeliveryStatus::Unknown);
        assert_eq!(results[1].status, DeliveryStatus::Accepted);
    }

    #[test]
    fn escape_preserves_chinese_and_quotes() {
        assert_eq!(escape_json_string("标题\"测试\""), "标题\\\"测试\\\"");
    }

    #[test]
    fn escape_backslash_not_doubled_wrongly() {
        assert_eq!(escape_json_string("a\\b"), "a\\\\b");
    }

    #[test]
    fn escape_keeps_cr_and_lf_semantics() {
        // CRLF 应转义为 \r\n 字面量，而不是丢弃 \r
        assert_eq!(escape_json_string("a\r\nb"), "a\\r\\nb");
        assert_eq!(escape_json_string("a\nb"), "a\\nb");
    }

    #[test]
    fn escape_tab_and_control_chars() {
        assert_eq!(escape_json_string("a\tb"), "a\\tb");
        assert_eq!(escape_json_string("a\u{1}b"), "a\\u0001b");
    }

    #[test]
    fn render_body_valid_json_with_special_chars() {
        let body = render_custom_body(
            "{\"title\":\"{title}\",\"content\":\"{content}\"}",
            "含\"引号\"",
            "第一行\r\n第二行\t制表",
            "2026-12-07 15:00:00",
        )
        .expect("应生成合法 JSON");
        let value: serde_json::Value = serde_json::from_str(&body).expect("应可解析");
        assert_eq!(value["title"], "含\"引号\"");
        assert_eq!(value["content"], "第一行\r\n第二行\t制表");
    }

    #[test]
    fn render_body_rejects_placeholder_outside_string() {
        let result = render_custom_body("{\"count\":{title}}", "3", "x", "t");
        assert!(result.is_err());
    }

    #[test]
    fn render_body_rejects_invalid_template() {
        let result = render_custom_body("not json {title}", "x", "y", "t");
        assert!(result.is_err());
    }

    #[test]
    fn headers_parse_ok_and_skip_blank_lines() {
        let parsed =
            parse_custom_headers("Authorization: Bearer xxx\n\nX-Env: prod").expect("应解析成功");
        assert_eq!(parsed.len(), 2);
    }

    #[test]
    fn headers_reject_line_without_colon() {
        assert!(parse_custom_headers("Authorization Bearer xxx").is_err());
    }

    #[test]
    fn headers_reject_duplicate_names_case_insensitive() {
        assert!(parse_custom_headers("X-Token: a\nx-token: b").is_err());
    }

    #[test]
    fn qq_secret_decrypt_roundtrip() {
        use aes_gcm::aead::{Aead, KeyInit};
        use aes_gcm::{Aes256Gcm, Key, Nonce};
        use base64::{engine::general_purpose::STANDARD, Engine};

        let key = [3u8; 32];
        let nonce = Nonce::from_slice(&[7u8; 12]);
        let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key));
        let combined = cipher
            .encrypt(nonce, b"test-client-secret".as_ref())
            .expect("加密应成功");
        let mut raw = nonce.to_vec();
        raw.extend_from_slice(&combined);
        let encoded = STANDARD.encode(raw);
        assert_eq!(
            decrypt_qq_client_secret(&encoded, &key).expect("解密应成功"),
            "test-client-secret"
        );
        // 密钥错误时必须失败而不是返回乱码
        assert!(decrypt_qq_client_secret(&encoded, &[9u8; 32]).is_err());
    }

    #[test]
    fn chunk_text_short_text_unchanged() {
        assert_eq!(
            chunk_text("一小段文字", 3800),
            vec!["一小段文字".to_string()]
        );
    }

    #[test]
    fn chunk_text_long_text_lossless() {
        let text = "第一行日志\n".repeat(500) + &"尾".repeat(100);
        let chunks = chunk_text(&text, 100);
        assert!(chunks.len() > 1);
        assert!(chunks.iter().all(|c| c.chars().count() <= 100));
        assert_eq!(chunks.concat(), text);
    }

    #[test]
    fn render_body_does_not_re_substitute_inserted_values() {
        // 标题里恰好含有 {time} 字样时不得被二次替换
        let body = render_custom_body(
            "{\"t\":\"{title}\",\"c\":\"{content}\"}",
            "标题 {time} 字面量",
            "正文",
            "2026-12-07 12:00:00",
        )
        .expect("渲染应成功");
        let parsed: serde_json::Value = serde_json::from_str(&body).expect("应为合法 JSON");
        assert_eq!(parsed["t"], "标题 {time} 字面量");
        assert_eq!(parsed["c"], "正文");
    }

    #[test]
    fn render_body_rejects_placeholder_in_key() {
        assert!(render_custom_body("{\"{title}\":\"x\"}", "t", "c", "now").is_err());
    }

    fn run_async<F: std::future::Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("测试运行时创建失败")
            .block_on(future)
    }

    /// 限时接受一个连接，避免客户端提前失败时测试线程永久阻塞在 accept 上。
    fn accept_with_timeout(listener: std::net::TcpListener) -> Option<std::net::TcpStream> {
        listener.set_nonblocking(true).ok()?;
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match listener.accept() {
                Ok((stream, _)) => {
                    // Windows (Winsock) 上从非阻塞 TcpListener accept 得到的 TcpStream 会继承非阻塞模式，
                    // 显式恢复阻塞模式并配置超时，避免后续 read/write 偶发 WouldBlock (10035) 或无限阻塞。
                    stream.set_nonblocking(false).ok()?;
                    stream.set_read_timeout(Some(Duration::from_secs(5))).ok()?;
                    stream.set_write_timeout(Some(Duration::from_secs(5))).ok()?;
                    return Some(stream);
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    if Instant::now() >= deadline {
                        return None;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(_) => return None,
            }
        }
    }

    /// 读取完整 HTTP 请求（含按 Content-Length 声明的正文），用于确认服务端已收到请求。
    fn read_full_http_request(stream: &mut std::net::TcpStream) -> Vec<u8> {
        use std::io::Read;

        let mut data = Vec::new();
        let mut buffer = [0u8; 1024];
        loop {
            let read = match stream.read(&mut buffer) {
                Ok(read) => read,
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) => panic!("读取请求失败: {error}"),
            };
            if read == 0 {
                break;
            }
            data.extend_from_slice(&buffer[..read]);
            if let Some(header_end) = data.windows(4).position(|window| window == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&data[..header_end]).to_ascii_lowercase();
                let content_length = headers
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length:"))
                    .and_then(|value| value.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                if data.len() >= header_end + 4 + content_length {
                    break;
                }
            }
        }
        data
    }

    #[test]
    fn legacy_get_attempts_full_encoded_url_at_and_above_warning_thresholds() {
        use std::io::Write;

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let mut request_lines = Vec::new();
            for _ in 0..5 {
                let mut stream = accept_with_timeout(listener.try_clone().unwrap())
                    .expect("missing GET request");
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let request = String::from_utf8(read_full_http_request(&mut stream)).unwrap();
                request_lines.push(request.lines().next().unwrap().to_owned());
                stream
                    .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                    .unwrap();
            }
            request_lines
        });
        let config: NotificationConfig = serde_json::from_value(serde_json::json!({
            "id": "mock",
            "type": "legacyWebhook",
            "url": format!("http://{address}/通知?t={{title}}&c={{content}}&fixed=yes"),
        }))
        .unwrap();
        let encoded_prefix = "/%E9%80%9A%E7%9F%A5?t=%E9%B1%BC%21&c=%7Btitle%7D%F0%9F%A6%80";
        let suffix = "&fixed=yes";
        let fixed_bytes = format!("http://{address}{encoded_prefix}{suffix}").len();
        let expected: Vec<_> = [2_000, 2_001, 4_096, 4_097, 8_192]
            .into_iter()
            .map(|size| {
                let padding = "a".repeat(size - fixed_bytes);
                let content = format!("{{title}}🦀{padding}");
                run_async(async {
                    let progress = Progress::default();
                    send_webhook(
                        &config,
                        "鱼!",
                        &content,
                        Deadline::now() + Duration::from_secs(15),
                        &progress,
                    )
                    .await
                    .unwrap();
                    assert_eq!(
                        progress.lock().unwrap().snapshot(&config, false).status,
                        DeliveryStatus::Accepted
                    );
                });
                format!("GET {encoded_prefix}{padding}{suffix} HTTP/1.1")
            })
            .collect();
        assert_eq!(server.join().unwrap(), expected);
    }

    #[test]
    fn custom_post_keeps_headers_and_expands_json_strings_once() {
        use std::io::Write;

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let mut stream = accept_with_timeout(listener).expect("missing POST request");
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let request = String::from_utf8(read_full_http_request(&mut stream)).unwrap();
            stream
                .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                .unwrap();
            request
        });
        let config: NotificationConfig = serde_json::from_value(serde_json::json!({
            "id": "mock",
            "type": "customWebhook",
            "url": format!("http://{address}/notify"),
            "headers": "X-Existing: old-value",
            "body": r#"{"title":"{title}","content":"{content}","time":"{time}"}"#,
        }))
        .unwrap();
        let title = "\"header\" 🦀";
        let content = "line one\nline two\\{time} {title} {content}";
        run_async(async {
            let progress = Progress::default();
            send_webhook(
                &config,
                title,
                content,
                Deadline::now() + Duration::from_secs(15),
                &progress,
            )
            .await
            .unwrap();
            assert_eq!(
                progress.lock().unwrap().snapshot(&config, false).status,
                DeliveryStatus::Accepted
            );
        });

        let request = server.join().unwrap();
        let (headers, body) = request.split_once("\r\n\r\n").unwrap();
        assert!(headers.starts_with("POST /notify HTTP/1.1\r\n"));
        assert!(headers
            .to_ascii_lowercase()
            .contains("\r\nx-existing: old-value"));
        let body: serde_json::Value = serde_json::from_str(body).unwrap();
        assert_eq!(body["title"], title);
        assert_eq!(body["content"], content);
        assert!(body["time"]
            .as_str()
            .is_some_and(|time| !time.is_empty() && time != "{time}"));
    }

    fn test_diagnostic(
        operation: NotificationOperation,
        stage: RequestStage,
        is_timeout: bool,
        is_connect: bool,
        is_request: bool,
    ) -> NetworkDiagnostic {
        NetworkDiagnostic {
            operation,
            stage,
            is_timeout,
            is_connect,
            is_request,
            io_kind: None,
            os_error: None,
            http_status: None,
        }
    }

    #[test]
    fn network_error_messages_are_actionable_and_do_not_claim_tls() {
        let timeout = test_diagnostic(
            NotificationOperation::QqBindPoll,
            RequestStage::RequestSend,
            true,
            false,
            false,
        );
        assert_eq!(timeout.user_message(), "请求超时，请检查网络后重试。");

        let connect = test_diagnostic(
            NotificationOperation::QqBindStart,
            RequestStage::RequestSend,
            false,
            true,
            false,
        );
        assert_eq!(
            connect.user_message(),
            "无法建立网络连接，请检查网络或代理设置。"
        );

        // 连接失败可能是 DNS、TCP、TLS、代理等任一原因，提示不得推断为证书问题。
        for diagnostic in [&timeout, &connect] {
            let message = diagnostic.user_message();
            assert!(!message.contains("证书"));
            assert!(!message.contains("TLS"));
            assert!(!message.contains("SSL"));
        }

        let read = test_diagnostic(
            NotificationOperation::QqSend,
            RequestStage::ResponseRead,
            false,
            false,
            true,
        );
        assert_eq!(
            read.user_message(),
            "读取服务响应失败，具体诊断信息已记录到日志。"
        );

        let unknown = test_diagnostic(
            NotificationOperation::CustomWebhook,
            RequestStage::RequestSend,
            false,
            false,
            false,
        );
        assert_eq!(
            unknown.user_message(),
            "请求发送失败，具体诊断信息已记录到日志。"
        );

        let build = test_diagnostic(
            NotificationOperation::LegacyWebhook,
            RequestStage::ClientBuild,
            false,
            false,
            false,
        );
        assert_eq!(
            build.user_message(),
            "无法初始化网络请求，具体诊断信息已记录到日志。"
        );
    }

    #[test]
    fn diagnostic_log_line_is_whitelisted_and_has_status() {
        let diagnostic = NetworkDiagnostic {
            operation: NotificationOperation::QqSend,
            stage: RequestStage::ResponseRead,
            is_timeout: false,
            is_connect: false,
            is_request: true,
            io_kind: Some("UnexpectedEof".to_string()),
            os_error: Some(10054),
            http_status: Some(503),
        };
        assert_eq!(
            diagnostic.log_line(7),
            "notification_network_error operation=qq_send stage=response_read is_timeout=false is_connect=false is_request=true io_kind=UnexpectedEof os_error=10054 http_status=503 suppressed=7"
        );
    }

    #[test]
    fn unknown_request_error_uses_generic_prompt() {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(2))
            .no_proxy()
            .build()
            .expect("构建客户端失败");
        // 相对 URL 无法构造请求，但既不是超时也不是连接失败，必须保留为未知原因。
        let error = run_async(async { client.get("not-a-valid-url").send().await })
            .expect_err("非法 URL 应失败");
        let diagnostic = NetworkDiagnostic::from_reqwest(
            NotificationOperation::CustomWebhook,
            RequestStage::RequestSend,
            &error,
            None,
        );
        assert!(!diagnostic.is_timeout);
        assert!(!diagnostic.is_connect);
        assert_eq!(
            diagnostic.user_message(),
            "请求发送失败，具体诊断信息已记录到日志。"
        );
        let line = diagnostic.log_line(0);
        assert!(line.contains("stage=request_send"));
        assert!(line.contains("is_timeout=false"));
        assert!(line.contains("is_connect=false"));
        assert!(!line.contains("not-a-valid-url"));
    }

    #[test]
    fn local_connect_failure_uses_connect_prompt_without_leaking_url() {
        // 先占用再释放一个本地端口，随后连接该端口：不依赖外部 DNS，也不依赖公网。
        // Windows 上拒绝连接可能耗时约 2 秒，所以请求超时留足余量；connect_timeout 单独限制建连。
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("绑定本地端口失败");
        let addr = listener.local_addr().expect("读取本地端口失败");
        drop(listener);

        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .connect_timeout(Duration::from_secs(5))
            .no_proxy()
            .build()
            .expect("构建客户端失败");
        let error = run_async(async {
            client
                .get(format!(
                    "http://{addr}/super-secret-token?openid=secret-openid"
                ))
                .send()
                .await
        })
        .expect_err("本地关闭端口应连接失败");

        let diagnostic = NetworkDiagnostic::from_reqwest(
            NotificationOperation::QqBindStart,
            RequestStage::RequestSend,
            &error,
            None,
        );
        assert!(
            diagnostic.is_connect,
            "本地连接失败应标记 is_connect: {}",
            diagnostic.log_line(0)
        );
        assert!(!diagnostic.is_timeout, "不应把连接失败标记为超时");
        assert_eq!(
            diagnostic.user_message(),
            "无法建立网络连接，请检查网络或代理设置。"
        );
        let line = diagnostic.log_line(0);
        assert!(line.contains("stage=request_send"));
        assert!(!line.contains("super-secret-token"));
        assert!(!line.contains("secret-openid"));
        assert!(!line.contains(&format!("{addr}")));
        assert!(!line.contains("证书"));
        assert!(!line.contains("TLS"));
    }

    #[test]
    fn local_timeout_is_classified_as_timeout() {
        use std::io::Read;

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("绑定本地端口失败");
        let addr = listener.local_addr().expect("读取本地端口失败");
        let server = std::thread::spawn(move || {
            if let Some(mut stream) = accept_with_timeout(listener) {
                let mut buffer = [0u8; 512];
                let _ = stream.read(&mut buffer);
                // 保持连接但不发响应，触发客户端请求超时。
                std::thread::sleep(Duration::from_millis(500));
            }
        });

        let client = reqwest::Client::builder()
            .timeout(Duration::from_millis(100))
            .no_proxy()
            .build()
            .expect("构建客户端失败");
        let error = run_async(async {
            client
                .get(format!("http://{addr}/super-secret-token"))
                .send()
                .await
        })
        .expect_err("服务端不响应应超时");
        server.join().expect("服务线程失败");

        let diagnostic = NetworkDiagnostic::from_reqwest(
            NotificationOperation::QqToken,
            RequestStage::RequestSend,
            &error,
            None,
        );
        assert!(diagnostic.is_timeout, "应标记 is_timeout");
        assert_eq!(diagnostic.user_message(), "请求超时，请检查网络后重试。");
        let line = diagnostic.log_line(0);
        assert!(line.contains("operation=qq_token"));
        assert!(!line.contains("super-secret-token"));
    }

    #[test]
    fn qq_send_timeout_after_full_request_is_uncertain() {
        use std::io::Write;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("绑定本地端口失败");
        let addr = listener.local_addr().expect("读取本地端口失败");
        let accepted = Arc::new(AtomicUsize::new(0));
        let accepted_server = accepted.clone();
        let server = std::thread::spawn(move || {
            if let Some(mut stream) = accept_with_timeout(listener) {
                accepted_server.fetch_add(1, Ordering::SeqCst);
                let request = read_full_http_request(&mut stream);
                assert!(
                    String::from_utf8_lossy(&request).contains("super-secret-body"),
                    "服务端应在超时前收到完整请求"
                );
                // 已收到完整请求，但延迟返回响应头：此时客户端无法判断消息是否已处理。
                std::thread::sleep(Duration::from_millis(1000));
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                );
                let _ = stream.flush();
            }
        });

        let client = reqwest::Client::builder()
            .timeout(Duration::from_millis(300))
            .no_proxy()
            .build()
            .expect("构建客户端失败");
        let error = run_async(async {
            client
                .post(format!("http://{addr}/v2/users/secret-openid/messages"))
                .header("Authorization", "QQBot super-secret-token")
                .json(&serde_json::json!({ "content": "super-secret-body" }))
                .send()
                .await
        })
        .expect_err("服务端延迟响应应超时");
        server.join().expect("服务线程失败");
        assert_eq!(accepted.load(Ordering::SeqCst), 1, "超时后不得自动重发");

        assert!(error.is_timeout());
    }

    #[test]
    fn truncated_response_is_classified_as_response_read() {
        use std::io::{Read, Write};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("绑定本地端口失败");
        let addr = listener.local_addr().expect("读取本地端口失败");
        let server = std::thread::spawn(move || {
            if let Some(mut stream) = accept_with_timeout(listener) {
                let mut request = [0u8; 1024];
                let _ = stream.read(&mut request);
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 20\r\nConnection: close\r\n\r\nshort",
                );
                let _ = stream.flush();
            }
        });

        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(2))
            .no_proxy()
            .build()
            .expect("构建客户端失败");
        let status = run_async(async {
            let response = client
                .post(format!("http://{addr}/super-secret-path"))
                .header("Authorization", "Bearer super-secret-header")
                .body("super-secret-body")
                .send()
                .await
                .expect("响应头应成功");
            let status = response.status().as_u16();
            let error = response.text().await.expect_err("截断的响应体应读取失败");
            (status, error)
        });
        server.join().expect("服务线程失败");

        let diagnostic = NetworkDiagnostic::from_reqwest(
            NotificationOperation::CustomWebhook,
            RequestStage::ResponseRead,
            &status.1,
            Some(status.0),
        );
        assert!(!diagnostic.is_timeout);
        assert!(!diagnostic.is_connect);
        assert_eq!(
            diagnostic.user_message(),
            "读取服务响应失败，具体诊断信息已记录到日志。"
        );
        let line = diagnostic.log_line(0);
        assert!(line.contains("stage=response_read"));
        assert!(line.contains("http_status=200"));
        for secret in [
            "super-secret-path",
            "super-secret-header",
            "super-secret-body",
        ] {
            assert!(!line.contains(secret), "日志不应包含 {secret}");
            assert!(!diagnostic.user_message().contains(secret));
        }
    }

    #[test]
    fn poll_log_throttle_limits_repeats_and_respects_reset() {
        let start = Instant::now();
        let mut throttle = PollErrorLogThrottle::default();
        assert_eq!(throttle.allow(start), Some(0));
        assert_eq!(throttle.allow(start + Duration::from_secs(1)), None);
        assert_eq!(throttle.allow(start + Duration::from_secs(2)), None);
        // 到达间隔后放行一条摘要，并带上此前被抑制的 2 条。
        assert_eq!(throttle.allow(start + Duration::from_secs(30)), Some(2));
        assert_eq!(throttle.allow(start + Duration::from_secs(31)), None);

        throttle.reset();
        assert_eq!(throttle.allow(start + Duration::from_secs(31)), Some(0));
    }

    #[test]
    fn poll_log_throttle_is_isolated_per_session() {
        let start = Instant::now();
        let session_a = Mutex::new(PollErrorLogThrottle::default());
        let session_b = Mutex::new(PollErrorLogThrottle::default());

        // 两个会话各自的首条失败都必须可见，不能互相压制。
        assert_eq!(session_a.lock().unwrap().allow(start), Some(0));
        assert_eq!(session_b.lock().unwrap().allow(start), Some(0));
        assert_eq!(
            session_a
                .lock()
                .unwrap()
                .allow(start + Duration::from_secs(1)),
            None
        );
        assert_eq!(
            session_b
                .lock()
                .unwrap()
                .allow(start + Duration::from_secs(1)),
            None
        );

        // A 恢复只重置 A；B 的持续失败仍保持静默，不会被 A 的成功意外放行。
        reset_poll_error_log_throttle(&session_a);
        assert_eq!(
            session_a
                .lock()
                .unwrap()
                .allow(start + Duration::from_secs(2)),
            Some(0)
        );
        assert_eq!(
            session_b
                .lock()
                .unwrap()
                .allow(start + Duration::from_secs(2)),
            None
        );

        // B 到达间隔后仍输出自己的摘要，包含此前被抑制的条数。
        assert_eq!(
            session_b
                .lock()
                .unwrap()
                .allow(start + Duration::from_secs(30)),
            Some(2)
        );
    }

    #[test]
    #[ignore = "manual: point MAA_TLS_TEST_ENDPOINT at a local HTTPS server with an untrusted certificate"]
    fn tls_failure_is_not_misreported_as_certificate_error() {
        let endpoint = std::env::var("MAA_TLS_TEST_ENDPOINT")
            .expect("请设置 MAA_TLS_TEST_ENDPOINT 指向使用不受信任证书的本地 HTTPS 服务");
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .no_proxy()
            .build()
            .expect("构建客户端失败");
        let error = run_async(async { client.get(&endpoint).send().await })
            .expect_err("不受信任证书应导致 TLS 失败");

        let diagnostic = NetworkDiagnostic::from_reqwest(
            NotificationOperation::QqBindStart,
            RequestStage::RequestSend,
            &error,
            None,
        );
        let line = diagnostic.log_line(0);
        assert!(line.contains("stage=request_send"));
        // 平台无法可靠区分证书、握手、代理等具体 TLS 原因时，只能保留为未知 / 连接失败，
        // 提示与日志都不得声称是证书问题。
        assert!(!diagnostic.user_message().contains("证书"));
        assert!(!diagnostic.user_message().contains("TLS"));
        assert!(!line.contains("证书"));
        assert!(!line.contains("TLS"));
        assert!(!line.contains("https://"));
        eprintln!("TLS diagnostic (sanitized): {line}");
    }
}
