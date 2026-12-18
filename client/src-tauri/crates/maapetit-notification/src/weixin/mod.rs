//! Opt-in, desktop-only iLink verification. Only confirmed sessions enter the system credential store.
mod vault;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::sync::oneshot;

const ROOT: &str = "https://ilinkai.weixin.qq.com";
const NETWORK: &str = "微信请求未完成，请检查网络或服务权限。";
pub(super) const REVOKED: &str = "微信会话已失效，请解除本地绑定后重新扫码。";
pub(super) const CHANGED: &str = "微信绑定已变更，请重新读取。";
const INVALID: &str = "微信返回缺少必要字段，已停止。";
const EXPIRED: &str = "会话已取消或超时，请重新绑定。";
type Result<T> = std::result::Result<T, &'static str>;

fn random() -> Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes).map_err(|_| "随机数生成失败")?;
    Ok(format!("{:032x}", u128::from_le_bytes(bytes)))
}
fn field<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or(INVALID)
}
fn metadata() -> Value {
    json!({"channel_version":concat!("3.0.0-beta-1/MaaPetit-",env!("CARGO_PKG_VERSION")),
 "bot_agent":concat!("MaaPetit/",env!("CARGO_PKG_VERSION"))})
}
// The iLink application header is stable across MaaPetit releases.
const APP_ID: &str = "bot";

fn request(path: &str, get: bool) -> Result<reqwest::RequestBuilder> {
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(36))
        .build()
        .map_err(|_| NETWORK)?;
    let url = format!("{ROOT}/ilink/bot/{path}");
    let r = if get {
        client.get(url)
    } else {
        let mut n = [0u8; 4];
        getrandom::getrandom(&mut n).map_err(|_| NETWORK)?;
        client
            .post(url)
            .header("AuthorizationType", "ilink_bot_token")
            .header(
                "X-WECHAT-UIN",
                STANDARD.encode(u32::from_le_bytes(n).to_string()),
            )
    };
    Ok(r.header("iLink-App-Id", APP_ID)
        .header("iLink-App-ClientVersion", "196608"))
}
const LONG_POLL_TIMEOUT: &str = "微信长轮询超时";
fn transport_error(e: reqwest::Error) -> &'static str {
    if e.is_timeout() && !e.is_connect() {
        LONG_POLL_TIMEOUT
    } else {
        NETWORK
    }
}

async fn response(req: reqwest::RequestBuilder) -> Result<Value> {
    let r = req.send().await.map_err(transport_error)?;
    if !r.status().is_success() {
        return Err("微信接口未返回成功状态，请核对应用授权。");
    }
    let v = read_json(r).await?;
    check_response(&v)?;
    Ok(v)
}

async fn read_json(mut r: reqwest::Response) -> Result<Value> {
    let mut bytes = Vec::new();
    while let Some(data) = r.chunk().await.map_err(transport_error)? {
        if bytes.len() + data.len() > 1024 * 1024 {
            return Err("微信响应超出本机读取限制。");
        }
        bytes.extend_from_slice(&data);
    }
    serde_json::from_slice(&bytes).map_err(|_| "微信响应无法解析为 JSON。")
}

fn check_response(v: &Value) -> Result<()> {
    if v["ret"] == -14 || v["errcode"] == -14 {
        return Err(REVOKED);
    }
    if !v.is_object()
        || ["ret", "errcode"]
            .iter()
            .any(|k| v.get(*k).is_some_and(|n| n != 0))
    {
        return Err("微信返回业务错误，未自动重试。");
    }
    Ok(())
}

#[derive(Clone, Default)]
struct Session {
    id: String,
    qr: String,
    token: String,
    owner: String,
    bot: String,
    challenge: String,
    cursor: String,
    failures: u8,
    context: String,
    until: Option<Instant>,
    pin: bool,
    scanned: bool,
}
// Dropping a pending verification closes its receiver and aborts the network wait.
struct Pending {
    session: Session,
    poll: Option<oneshot::Sender<()>>,
}

impl Pending {
    fn new(session: Session) -> Self {
        Self {
            session,
            poll: None,
        }
    }
}

struct ActiveBinding {
    automatic: bool,
    consent_revision: u64,
    id: String,
    identity: [u8; 32],
}

// Changing the active handle invalidates any outstanding verification.
#[derive(Default)]
struct Sessions {
    active: Option<ActiveBinding>,
    pending: Option<Pending>,
}
static STATE: Mutex<Sessions> = Mutex::new(Sessions {
    active: None,
    pending: None,
});

// Never block the UI or an async worker on a credential service or its session lock.
async fn transaction<T: Send + 'static>(
    operation: impl FnOnce(&mut Sessions) -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(move || {
        let mut state = STATE.lock().map_err(|_| CHANGED)?;
        operation(&mut state)
    })
    .await
    .map_err(|_| CHANGED)?
}

impl Sessions {
    fn check_target(&self, replace_id: Option<&str>) -> Result<()> {
        if self.active.as_ref().map(|active| active.id.as_str()) != replace_id {
            return Err(EXPIRED);
        }
        Ok(())
    }

    fn begin_poll(&mut self, id: &str) -> Result<(Session, oneshot::Receiver<()>)> {
        if self.pending.as_ref().is_some_and(|p| p.session.expired()) {
            self.pending = None;
        }
        let pending = self
            .pending
            .as_mut()
            .filter(|p| p.session.id == id)
            .ok_or(EXPIRED)?;
        if pending.poll.as_ref().is_some_and(|tx| !tx.is_closed()) {
            return Err("上次请求尚未结束");
        }
        let (tx, rx) = oneshot::channel();
        pending.poll = Some(tx);
        Ok((pending.session.clone(), rx))
    }

    fn commit_poll(&mut self, session: Session) -> Result<()> {
        if session.expired()
            || !self
                .pending
                .as_ref()
                .is_some_and(|p| p.session.id == session.id)
        {
            return Err(EXPIRED);
        }
        self.pending = Some(Pending::new(session));
        Ok(())
    }

    fn cancel(&mut self, id: &str) {
        if self.pending.as_ref().is_some_and(|p| p.session.id == id) {
            self.pending = None;
        }
    }

    fn activate(&mut self, id: String, binding: &vault::Binding) -> Value {
        self.pending = None;
        self.active = Some(ActiveBinding {
            automatic: binding.automatic,
            consent_revision: 0,
            id: id.clone(),
            identity: binding.identity(),
        });
        json!({"id":id,"automatic":binding.automatic,"recipient":masked_owner(&binding.owner)})
    }

    fn confirm(
        &mut self,
        id: String,
        save: impl FnOnce(&vault::Binding) -> Result<()>,
    ) -> Result<Value> {
        let s = self
            .pending
            .as_ref()
            .map(|p| &p.session)
            .filter(|s| s.id == id && !s.context.is_empty() && !s.expired())
            .ok_or(EXPIRED)?;
        let binding = vault::Binding::new(
            s.token.clone(),
            s.owner.clone(),
            s.bot.clone(),
            s.context.clone(),
            false,
        )?;
        save(&binding)?;
        Ok(self.activate(id, &binding))
    }
}

fn masked_owner(owner: &str) -> String {
    let local = owner.split('@').next().unwrap_or_default();
    if local.len() >= 8 && local.is_ascii() {
        let tail = &local[local.len() - 4..];
        if tail
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return format!("••••{tail}");
        }
    }
    use sha2::{Digest, Sha256};
    let hash = Sha256::digest(owner.as_bytes());
    format!("指纹 {:02X}{:02X}{:02X}", hash[0], hash[1], hash[2])
}
static START: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

impl Session {
    fn expired(&self) -> bool {
        self.until.is_some_and(|t| Instant::now() >= t)
    }
}

impl Sessions {
    fn restore(&mut self) -> Result<Value> {
        *self = Self::default();
        let saved = vault::with_local(vault::Vault::load)?;
        let Some(binding) = saved else {
            return Ok(Value::Null);
        };
        let id = random()?;
        Ok(self.activate(id, &binding))
    }

    // Serialize handle validation and credential access with unlink and rebind.
    // Never retain the state lock while waiting on the network.
    fn with_binding<T>(
        &mut self,
        id: &str,
        operation: impl FnOnce(&vault::Vault, vault::Binding) -> Result<T>,
    ) -> Result<T> {
        let active = self
            .active
            .as_ref()
            .filter(|active| active.id == id)
            .ok_or(CHANGED)?;
        let loaded = vault::with_held(|store| {
            let binding = store.verified(&active.identity)?;
            Ok(operation(store, binding))
        });
        match loaded {
            Ok(result) => result,
            Err(_) => {
                *self = Self::default();
                Err(CHANGED)
            }
        }
    }
}
pub async fn start(replace_id: Option<String>) -> Result<Value> {
    let _guard = START.try_lock().map_err(|_| "上次请求尚未结束")?;
    let replace_id = transaction(move |state| {
        state.check_target(replace_id.as_deref())?;
        if let Some(active) = &state.active {
            vault::with_held(|store| store.verified(&active.identity))?;
        } else if vault::with_local(vault::Vault::load)?.is_some() {
            return Err(CHANGED);
        }
        Ok(replace_id)
    })
    .await?;
    Session::start(replace_id).await
}

impl Session {
    async fn start(replace_id: Option<String>) -> Result<Value> {
        let id = random()?;
        let mut s = Self {
            id: id.clone(),
            until: Some(Instant::now() + Duration::from_secs(300)),
            ..Default::default()
        };
        let v = response(
            request("get_bot_qrcode?bot_type=3", false)?.json(&json!({"local_token_list":[]})),
        )
        .await?;
        s.qr = field(&v, "qrcode")?.into();
        let content = field(&v, "qrcode_img_content")?;
        let svg = qrcode::QrCode::new(content.as_bytes())
            .map_err(|_| INVALID)?
            .render::<qrcode::render::svg::Color>()
            .min_dimensions(240, 240)
            .build();
        transaction(move |state| {
            state.check_target(replace_id.as_deref())?;
            state.pending = Some(Pending::new(s));
            Ok(())
        })
        .await?;
        Ok(json!({"id":id,"image":format!("data:image/svg+xml;base64,{}",STANDARD.encode(svg))}))
    }

    fn scan_status(&mut self, reply: Result<Value>) -> Result<Value> {
        // A PIN submission must never be replayed after a lost response.
        let submitted_pin = std::mem::take(&mut self.pin);
        let status = if self.scanned { "scaned" } else { "wait" };
        match reply {
            Ok(value) => {
                self.failures = 0;
                self.bind(&value)
            }
            Err(LONG_POLL_TIMEOUT) if !submitted_pin => Ok(json!({
                "stage":status, "note":"本次状态查询超时，正在继续等待微信确认，请勿重复扫码。"
            })),
            Err(NETWORK) if !submitted_pin && self.failures < 3 => {
                self.failures += 1;
                Ok(
                    json!({"stage":status,"note":"电脑与微信服务的连接暂时中断，正在重新查询扫码状态。"}),
                )
            }
            Err(e) => Err(e),
        }
    }

    fn bind(&mut self, v: &Value) -> Result<Value> {
        let status = field(v, "status")?;
        match status {
            "wait" => Ok(
                json!({"stage":"wait","note":"微信服务尚未确认扫码。若手机已报错，请取消本次绑定，保留原有连接。"}),
            ),
            "scaned" => {
                self.scanned = true;
                Ok(json!({"stage":"scaned"}))
            }
            "need_verifycode" | "confirmed_but_need_verifycode" => {
                self.pin = true;
                Ok(json!({"stage":"pin"}))
            }
            "confirmed" => {
                if !matches!(
                    field(v, "baseurl")?,
                    "https://ilinkai.weixin.qq.com" | "https://ilinkai.weixin.qq.com/"
                ) {
                    return Err("服务地址不在已核对范围，已停止。");
                }
                self.owner = field(v, "ilink_user_id")?.into();
                self.bot = field(v, "ilink_bot_id")?.into();
                self.token = field(v, "bot_token")?.into();
                self.qr.clear();
                self.challenge = format!("MaaPetit-{}", &random()?[..12]);
                Ok(json!({"stage":"context","challenge":self.challenge}))
            }
            "expired" => Err(EXPIRED),
            "verify_code_blocked" => Err("PIN 已锁定，停止绑定。"),
            "binded_redirect" => Err("已有绑定，未接管原连接。"),
            "scaned_but_redirect" => Err("需要切换服务主机，已停止。"),
            _ => Err("不支持此验证步骤，已停止。"),
        }
    }

    fn activation<'a>(&self, m: &'a Value) -> Result<&'a str> {
        if m.get("group_id").is_some_and(|g| g != "") {
            return Err("已忽略群消息，请在本人单聊中发送。");
        }
        if m["message_type"] != 1 || m["from_user_id"] != self.owner || m["to_user_id"] != self.bot
        {
            return Err("消息的发送人或接收方与扫码绑定不匹配，仍在等待本人私聊。");
        }
        let items = m["item_list"]
            .as_array()
            .ok_or("请单独发送纯文本校验码。")?;
        if self.challenge.is_empty()
            || items.len() != 1
            || items[0]["type"] != 1
            || items[0]["text_item"]["text"].as_str().map(str::trim)
                != Some(self.challenge.as_str())
        {
            return Err("校验码不匹配，请复制当前完整校验码，单独发送纯文本。");
        }
        field(m, "context_token").map_err(|_| "消息缺少会话上下文，请在本人单聊中重新发送校验码。")
    }

    fn waiting(&self, note: &str) -> Value {
        json!({"stage":"context","challenge":self.challenge,"note":note})
    }

    // getupdates may omit zero-valued ret, empty msgs and an unchanged cursor.
    // Only this read-only poll may resume after timeout. Never replay a PIN or send.
    fn receive(&mut self, reply: Result<Value>) -> Result<Value> {
        let batch = match reply {
            Ok(v) => v,
            Err(LONG_POLL_TIMEOUT) => return Ok(self.waiting("仍在等待微信消息，无需重新扫码。")),
            Err(NETWORK) if self.failures < 3 => {
                self.failures += 1;
                return Ok(self.waiting("网络暂时中断，正在重试接收。"));
            }
            Err(e) => return Err(e),
        };
        self.failures = 0;
        let messages = match batch.get("msgs") {
            None | Some(Value::Null) => &[][..],
            Some(Value::Array(items)) => items.as_slice(),
            _ => return Err("微信消息列表格式异常。"),
        };
        let mut note = "";
        for message in messages {
            match self.activation(message) {
                Ok(ctx) => {
                    self.context = ctx.into();
                    self.challenge.clear();
                    self.cursor.clear();
                    return Ok(json!({"stage":"verify"}));
                }
                Err(reason) => note = reason,
            }
        }
        if let Ok(cursor) = field(&batch, "get_updates_buf") {
            self.cursor = cursor.into();
        }
        Ok(self.waiting(note))
    }
}

pub async fn poll(id: String, pin: Option<String>) -> Result<Value> {
    let (mut session, mut cancelled) = transaction(move |state| state.begin_poll(&id)).await?;
    let out = tokio::select! {
        biased;
        _ = &mut cancelled => return Err(EXPIRED),
        result = session.poll(pin) => result?,
    };
    transaction(move |state| state.commit_poll(session)).await?;
    Ok(out)
}

impl Session {
    async fn poll(&mut self, pin: Option<String>) -> Result<Value> {
        if !self.context.is_empty() {
            return Err("请确认本人单聊");
        }
        let out = if self.token.is_empty() {
            let mut req = request("get_qrcode_status", true)?.query(&[("qrcode", &self.qr)]);
            if self.pin {
                let code = pin
                    .filter(|p| {
                        (1..=12).contains(&p.len()) && p.bytes().all(|n| n.is_ascii_digit())
                    })
                    .ok_or("PIN 格式错误")?;
                req = req.query(&[("verify_code", code)]);
            }
            self.scan_status(response(req).await)?
        } else {
            let reply = response(
                request("getupdates", false)?
                    .bearer_auth(&self.token)
                    .json(&json!({"base_info":metadata(),"get_updates_buf":self.cursor})),
            )
            .await;
            self.receive(reply)?
        };
        Ok(out)
    }
}
pub async fn confirm(id: String) -> Result<Value> {
    transaction(move |state| {
        let replacing = state.active.as_ref().map(|active| active.identity);
        let result = state.confirm(id.clone(), |binding| {
            if let Some(identity) = replacing {
                return vault::with_held(|store| {
                    store.verified(&identity)?;
                    store.save(binding)
                });
            }
            vault::with_local(|store| {
                if store.load()?.is_some() {
                    return Err(CHANGED);
                }
                store.save(binding)
            })
        });
        // Only a candidate that expired before writing can leave the original binding intact.
        if result == Err(EXPIRED) {
            state.cancel(&id);
            return Ok(json!({ "code": "candidate_expired" }));
        }
        result
    })
    .await
}

pub async fn clear(id: String) -> Result<()> {
    transaction(move |state| {
        state.cancel(&id);
        Ok(())
    })
    .await
}

pub async fn restore() -> Result<Value> {
    let _guard = START.try_lock().map_err(|_| "微信正在绑定，请稍后重试。")?;
    transaction(Sessions::restore).await
}

impl ActiveBinding {
    fn set_consent(&mut self, enabled: bool) {
        if self.automatic != enabled {
            self.consent_revision += 1;
            self.automatic = enabled;
        }
    }

    fn permits_automatic(&self, handle: &str) -> bool {
        self.automatic && self.automatic_handle() == handle
    }

    fn automatic_handle(&self) -> String {
        format!("{}:{}", self.id, self.consent_revision)
    }
}

/// Capture the current binding and consent for one automatic event.
pub fn automatic_recipient() -> Option<String> {
    if option_env!("VITE_CLAWBOT_LAB") == Some("1") {
        return None;
    }
    let state = STATE.lock().ok()?;
    state
        .active
        .as_ref()
        .filter(|active| active.automatic)
        .map(ActiveBinding::automatic_handle)
}

pub async fn set_automatic(id: String, enabled: bool) -> Result<()> {
    transaction(move |state| {
        state.with_binding(&id, |store, mut binding| {
            binding.automatic = enabled;
            store.save(&binding)
        })?;
        state.active.as_mut().ok_or(CHANGED)?.set_consent(enabled);
        Ok(())
    })
    .await
}

pub async fn unlink() -> Result<()> {
    transaction(|state| {
        *state = Sessions::default();
        vault::unlink()
    })
    .await
}

pub(super) async fn prepare(
    id: String,
    text: String,
    manual: bool,
) -> Result<reqwest::RequestBuilder> {
    transaction(move |state| {
        let id = if !manual {
            state
                .active
                .as_ref()
                .filter(|active| active.permits_automatic(&id))
                .ok_or(CHANGED)?
                .id
                .clone()
        } else {
            id
        };
        state.with_binding(&id, |_, binding| binding.text_request(&text, manual))
    })
    .await
}

impl vault::Binding {
    fn text_request(&self, text: &str, manual: bool) -> Result<reqwest::RequestBuilder> {
        if !manual && !self.automatic {
            return Err("微信渠道已关闭");
        }
        if text.chars().count() > 1800 {
            return Err("超过微信通知单条限制，请使用简洁通知");
        }
        Ok(request("sendmessage", false)?
            .bearer_auth(&self.token)
            .json(&json!({
                "base_info": metadata(),
                "msg": {
                    "from_user_id": "", "to_user_id": self.owner, "client_id": random()?,
                    "message_type": 2, "message_state": 2, "context_token": self.context,
                    "item_list": [{"type": 1, "text_item": {"text": text}}]
                }
            })))
    }
}

#[derive(Debug, PartialEq)]
pub(super) enum SendOutcome {
    Candidate,
    Revoked,
    Rejected(i32),
    Unknown(String),
}

fn classify(reply: Result<Value>) -> SendOutcome {
    let value = match reply {
        Ok(value) => value,
        Err(LONG_POLL_TIMEOUT) => return SendOutcome::Unknown("读取微信响应超时。".into()),
        Err(NETWORK) => return SendOutcome::Unknown("读取微信响应时连接中断。".into()),
        Err(_) => return SendOutcome::Unknown("无法解析微信响应。".into()),
    };
    match check_response(&value) {
        Err(REVOKED) => return SendOutcome::Revoked,
        Ok(()) if value["ret"] == 0 => return SendOutcome::Candidate,
        _ => (),
    }
    // Never expose server-supplied error text or arbitrary JSON to the UI.
    for key in ["errcode", "ret"] {
        if let Some(code) = value[key].as_i64().and_then(|n| i32::try_from(n).ok()) {
            if code != 0 {
                return SendOutcome::Rejected(code);
            }
        }
    }
    SendOutcome::Unknown("微信响应缺少有效的投递状态。".into())
}

pub(super) async fn send(id: &str, req: reqwest::RequestBuilder) -> SendOutcome {
    let outcome = match req.send().await {
        Ok(r) if r.status().is_success() => classify(read_json(r).await),
        Ok(r) => SendOutcome::Unknown(format!("微信接口返回 HTTP {}。", r.status().as_u16())),
        Err(e) if e.is_timeout() => SendOutcome::Unknown("微信请求超时。".into()),
        Err(e) if e.is_connect() => SendOutcome::Unknown("无法连接微信服务。".into()),
        Err(_) => SendOutcome::Unknown("微信请求未完成。".into()),
    };
    if outcome == SendOutcome::Revoked {
        let id = id.to_owned();
        let suspended = transaction(move |state| {
            if let Some(active) = state
                .active
                .as_ref()
                .filter(|active| active.id == id || active.automatic_handle() == id)
            {
                let identity = active.identity;
                *state = Sessions::default();
                vault::with_held(|store| {
                    store.verified(&identity)?;
                    store.suspend()
                })?;
            }
            Ok(())
        })
        .await;
        if suspended.is_err() {
            log::warn!("微信会话已失效，无法保存暂停状态，请解除本地绑定");
        }
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binding_requires_valid_host_and_all_identifiers() {
        let mut s = Session::default();
        let good = json!({"status":"confirmed","baseurl":ROOT,"ilink_user_id":"owner","ilink_bot_id":"bot","bot_token":"fixture"});
        for key in ["ilink_user_id", "ilink_bot_id", "bot_token", "baseurl"] {
            let mut bad = good.clone();
            bad.as_object_mut().unwrap().remove(key);
            assert!(s.bind(&bad).is_err());
        }
        for host in [
            "https://ilinkai.weixin.qq.com.invalid",
            "http://ilinkai.weixin.qq.com",
            "https://ilinkai.weixin.qq.com:444",
        ] {
            let mut bad = good.clone();
            bad["baseurl"] = json!(host);
            assert!(s.bind(&bad).is_err());
        }
        let out = s.bind(&good).unwrap();
        assert_eq!(out["stage"], "context");
        assert!(!out.to_string().contains("fixture"));
        assert!(s.context.is_empty());
    }

    #[test]
    fn only_matching_challenge_can_prepare_confirmation() {
        let s = Session {
            owner: "owner".into(),
            bot: "bot".into(),
            challenge: "code".into(),
            ..Default::default()
        };
        let good = json!({"from_user_id":"owner","to_user_id":"bot","message_type":1,"context_token":"fixture",
            "item_list":[{"type":1,"text_item":{"text":"code"}}]});
        assert_eq!(s.activation(&good), Ok("fixture"));
        for key in [
            "from_user_id",
            "to_user_id",
            "message_type",
            "context_token",
            "item_list",
        ] {
            let mut bad = good.clone();
            bad.as_object_mut().unwrap().remove(key);
            assert!(s.activation(&bad).is_err());
        }
        for key in ["group_id", "from_user_id", "to_user_id"] {
            let mut bad = good.clone();
            bad[key] = json!("other");
            assert!(s.activation(&bad).is_err());
        }
        let mut bad = good;
        bad["item_list"][0]["text_item"]["text"] = json!("wrong");
        assert!(s.activation(&bad).is_err());
    }

    #[test]
    fn scan_queries_survive_timeouts_without_replaying_a_pin() {
        let mut session = Session::default();
        assert_eq!(
            session.scan_status(Err(LONG_POLL_TIMEOUT)).unwrap()["stage"],
            "wait"
        );
        for _ in 0..3 {
            assert_eq!(session.scan_status(Err(NETWORK)).unwrap()["stage"], "wait");
        }
        assert_eq!(session.scan_status(Err(NETWORK)), Err(NETWORK));
        session.scan_status(Ok(json!({"status":"scaned"}))).unwrap();
        assert_eq!(
            session.scan_status(Err(LONG_POLL_TIMEOUT)).unwrap()["stage"],
            "scaned"
        );
        assert_eq!(
            session.scan_status(Err(NETWORK)).unwrap()["stage"],
            "scaned"
        );
        assert_eq!(session.scan_status(Err(REVOKED)), Err(REVOKED));
        for error in [NETWORK, LONG_POLL_TIMEOUT] {
            session
                .scan_status(Ok(json!({"status":"need_verifycode"})))
                .unwrap();
            assert_eq!(session.scan_status(Err(error)), Err(error));
        }
    }

    #[test]
    fn empty_polls_keep_cursor_and_a_reply_needs_no_new_cursor() {
        let mut s = Session {
            owner: "owner".into(),
            bot: "bot".into(),
            challenge: "code".into(),
            cursor: "old".into(),
            ..Default::default()
        };
        for batch in [
            json!({}),
            json!({"ret":0,"msgs":[],"get_updates_buf":""}),
            json!({"msgs":null}),
        ] {
            assert_eq!(s.receive(Ok(batch)).unwrap()["stage"], "context");
            assert_eq!(s.cursor, "old");
        }
        assert_eq!(
            s.receive(Err(LONG_POLL_TIMEOUT)).unwrap()["stage"],
            "context"
        );
        let msg = json!({"from_user_id":"owner","to_user_id":"bot","message_type":1,"context_token":"fixture",
            "item_list":[{"type":1,"text_item":{"text":" code\n"}}]});
        let out = s.receive(Ok(json!({"msgs":[{},msg]}))).unwrap();
        assert_eq!(out, json!({"stage":"verify"}));
        assert_eq!(s.context, "fixture");
        assert!(s.cursor.is_empty() && s.challenge.is_empty());
    }

    #[test]
    fn only_transient_receive_errors_retry_and_never_confirm() {
        let mut s = Session::default();
        for _ in 0..3 {
            assert!(s.receive(Err(NETWORK)).is_ok());
        }
        assert!(s.receive(Err(NETWORK)).is_err());
        for bad in [
            json!({"ret":-14}),
            json!({"ret":0,"errcode":42}),
            json!({"ret":"0"}),
            json!([]),
        ] {
            assert!(check_response(&bad).is_err());
        }
        let out = s
            .receive(Ok(
                json!({"msgs":[{"group_id":"group"}],"get_updates_buf":"next"}),
            ))
            .unwrap();
        assert_eq!(s.cursor, "next");
        assert!(out["note"].as_str().unwrap().contains("群消息"));
        assert!(s.context.is_empty());
    }

    #[test]
    fn unsupported_transitions_stop_without_forwarding() {
        let mut s = Session::default();
        for status in [
            "expired",
            "verify_code_blocked",
            "binded_redirect",
            "scaned_but_redirect",
            "unknown",
        ] {
            assert!(s.bind(&json!({"status":status})).is_err());
        }
        for status in ["need_verifycode", "confirmed_but_need_verifycode"] {
            assert_eq!(s.bind(&json!({"status":status})).unwrap()["stage"], "pin");
        }
        assert!(matches!(
            Sessions::default().with_binding("no-session", |_, _| Ok(())),
            Err(CHANGED)
        ));
    }

    #[test]
    fn only_explicit_expiry_suspends_delivery() {
        let reply = |v: Value| classify(Ok(v));
        assert_eq!(reply(json!({"ret": -14})), SendOutcome::Revoked);
        assert_eq!(
            reply(json!({"ret": 0, "errcode": -14})),
            SendOutcome::Revoked
        );
        assert_eq!(reply(json!({"ret": 0})), SendOutcome::Candidate);
        assert_eq!(
            reply(json!({"ret": -1, "errcode": 42, "errmsg":"private"})),
            SendOutcome::Rejected(42)
        );
        assert_eq!(reply(json!({"ret": -3})), SendOutcome::Rejected(-3));
        for v in [json!({}), json!({"ret":0,"errcode":"private"})] {
            assert!(
                matches!(reply(v), SendOutcome::Unknown(detail) if !detail.contains("private"))
            );
        }
        assert!(matches!(classify(Err(NETWORK)), SendOutcome::Unknown(_)));
    }

    #[test]
    fn disabled_binding_rejects_reports_and_only_allows_manual_samples() {
        let binding = vault::Binding::new(
            "fixture".into(),
            "owner".into(),
            "bot".into(),
            "context".into(),
            false,
        )
        .unwrap();
        assert!(matches!(
            binding.text_request("report", false),
            Err("微信渠道已关闭")
        ));
        assert!(binding.text_request(&"字".repeat(1801), true).is_err());
        let req = binding
            .text_request("sample", true)
            .unwrap()
            .build()
            .unwrap();
        let body: Value = serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
        assert_eq!(body["msg"]["to_user_id"], "owner");
        assert_eq!(body["msg"]["context_token"], "context");
    }

    #[test]
    fn all_endpoints_use_bot_and_identify_maapetit() {
        for (path, get) in [
            ("get_bot_qrcode?bot_type=3", false),
            ("get_qrcode_status", true),
            ("getupdates", false),
            ("sendmessage", false),
        ] {
            let req = request(path, get);
            let req = req.unwrap().build().unwrap();
            assert_eq!(req.headers()["ilink-app-id"], "bot");
            assert_eq!(req.headers()["ilink-app-clientversion"], "196608");
            assert!(!req.headers().contains_key("authorization"));
        }
        assert!(metadata()["bot_agent"]
            .as_str()
            .unwrap()
            .starts_with("MaaPetit/"));
    }

    #[test]
    fn polling_has_no_bearer_or_post_headers() {
        let get = request("get_qrcode_status", true).unwrap().build().unwrap();
        assert_eq!(get.url().host_str(), Some("ilinkai.weixin.qq.com"));
        for key in ["authorization", "authorizationtype", "x-wechat-uin"] {
            assert!(!get.headers().contains_key(key));
        }
        assert_eq!(get.headers()["ilink-app-id"], APP_ID);
        assert_ne!(metadata()["bot_agent"], "OpenClaw");
    }

    #[test]
    fn automatic_delivery_requires_the_current_consent_even_for_the_same_binding() {
        let mut binding = ActiveBinding {
            consent_revision: 0,
            automatic: true,
            id: "bound".into(),
            identity: [0; 32],
        };
        let first = binding.automatic_handle();
        binding.set_consent(true);
        assert!(binding.permits_automatic(&first));
        assert!(!binding.permits_automatic("bound"));
        binding.set_consent(false);
        assert!(!binding.permits_automatic(&first));
        binding.set_consent(true);
        assert!(!binding.permits_automatic(&first));
        assert!(binding.permits_automatic(&binding.automatic_handle()));
    }

    #[test]
    fn replacing_requires_the_current_handle_and_explicit_confirmation() {
        let mut state = Sessions {
            active: Some(ActiveBinding {
                consent_revision: 0,
                automatic: false,
                id: "old".into(),
                identity: [0; 32],
            }),
            pending: None,
        };
        assert!(state.check_target(None).is_err());
        assert!(state.check_target(Some("other")).is_err());
        state.check_target(Some("old")).unwrap();
        let next = Session {
            id: "new".into(),
            token: "fixture".into(),
            owner: "testuser1234@im.wechat".into(),
            bot: "bot".into(),
            context: "context".into(),
            ..Default::default()
        };
        state.pending = Some(Pending::new(next.clone()));
        state.cancel("new");
        assert!(state.confirm("new".into(), |_| panic!()).is_err());
        state.check_target(Some("old")).unwrap();
        state.pending = Some(Pending::new(next));
        state.cancel("stale");
        assert!(state.confirm("new".into(), |_| Err("failed")).is_err());
        state.check_target(Some("old")).unwrap();
        let result = state.confirm("new".into(), |_| Ok(())).unwrap();
        assert_eq!(
            result,
            json!({"id":"new","automatic":false,"recipient":"••••1234"})
        );
        assert!(state.pending.is_none());
        assert!(state.check_target(Some("old")).is_err());
        assert!(masked_owner("short@im.wechat").starts_with("指纹 "));
    }

    #[test]
    fn cancelling_poll_releases_wait_and_rejects_late_results() {
        let mut state = Sessions::default();
        let start = |id: &str| {
            Pending::new(Session {
                id: id.into(),
                ..Session::default()
            })
        };
        state.pending = Some(start("old"));
        let (old, mut cancel) = state.begin_poll("old").unwrap();
        assert!(state.begin_poll("old").is_err());
        state.cancel("other");
        assert!(matches!(
            cancel.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        state.cancel("old");
        assert!(matches!(
            cancel.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
        state.pending = Some(start("new"));
        let (new, _cancel) = state.begin_poll("new").unwrap();
        assert!(state.commit_poll(old).is_err());
        state.commit_poll(new).unwrap();
        assert!(state.begin_poll("new").is_ok());
    }
}
