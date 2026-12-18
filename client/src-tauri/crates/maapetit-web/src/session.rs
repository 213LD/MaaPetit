//! One-use pairing secrets and revocable browser sessions.
use super::*;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    io,
    path::PathBuf,
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;
use tokio::{sync::watch, time::Instant};

/// Revocation interrupts live sockets and outstanding preparations.
#[derive(Clone)]
pub(super) struct Lease {
    revoked: watch::Receiver<()>,
    renewal: watch::Sender<Option<(String, Instant)>>,
}
impl Lease {
    pub fn renew(&self, run: String) {
        self.renewal.send_replace(Some((run, Instant::now())));
    }

    pub async fn preparation_expired(self, run: String) {
        // Background tabs can throttle timers to once a minute.
        const TTL: Duration = Duration::from_secs(90);
        let mut heartbeat = self.renewal.subscribe();
        let mut deadline = Instant::now() + TTL;
        let expired = self.expired();
        tokio::pin!(expired);
        loop {
            tokio::select! {
                ()=&mut expired=>return,
                ()=tokio::time::sleep_until(deadline)=>return,
                update=heartbeat.changed()=>{
                    if update.is_err(){return;}
                    if let Some((id,at))=&*heartbeat.borrow_and_update(){
                        if id==&run && *at<deadline {deadline=*at+TTL;}
                    }
                }
            }
        }
    }

    /// Sender drop revokes all open sockets for this session.
    pub async fn expired(mut self) {
        let _ = self.revoked.changed().await;
    }
}
/// Only the owning host may issue a new pairing code.
#[derive(Default)]
pub(super) struct Sessions {
    path: Option<PathBuf>,
    registry: Mutex<Registry>,
    /// Wakes the terminal host to provide the next one-use pairing code.
    pub redeemed: tokio::sync::Notify,
}

#[derive(Default)]
struct Registry {
    pair: Option<(String, Instant)>,
    active: BTreeMap<String, Active>,
    failures: u8,
    cooldown: Option<Instant>,
    closed: bool,
}

/// Internal revocation key is independent of the bearer credential.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct Active {
    id: String,
    device: String,
    paired_at: u64,
    #[serde(skip, default = "revocation")]
    tx: watch::Sender<()>,
    #[serde(skip, default = "heartbeat")]
    renewal: watch::Sender<Option<(String, Instant)>>,
}

fn revocation() -> watch::Sender<()> {
    watch::channel(()).0
}
fn heartbeat() -> watch::Sender<Option<(String, Instant)>> {
    watch::channel(None).0
}

// Only a verifier of the random 256-bit credential belongs on disk.
fn verifier(key: &str) -> String {
    format!("{:x}", Sha256::digest(key.as_bytes()))
}

/// Desktop snapshot. The pairing secret is only returned once by pair_web.
#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    pub devices: Vec<SessionInfo>,
    pub pairing_seconds_left: Option<u64>,
}

/// Non-secret device metadata for authenticated administration.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    id: String,
    device: String,
    current: bool,
    paired_at: u64,
}

/// Randomness comes from the operating system.
fn secret() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}
impl Sessions {
    pub(super) fn open(path: PathBuf) -> io::Result<Self> {
        let active = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|err| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("{}: {err}", path.display()),
                )
            })?,
            Err(err) if err.kind() == io::ErrorKind::NotFound => BTreeMap::new(),
            Err(err) => return Err(err),
        };
        Ok(Self {
            path: Some(path),
            registry: Mutex::new(Registry {
                active,
                ..Registry::default()
            }),
            redeemed: Default::default(),
        })
    }

    // Serialize mutations with shutdown. Publish only after a successful atomic replacement.
    fn update(
        &self,
        state: &mut Registry,
        change: impl FnOnce(&mut BTreeMap<String, Active>),
    ) -> io::Result<()> {
        if state.closed {
            return Err(io::Error::other("Web service stopped"));
        }
        let mut next = state.active.clone();
        change(&mut next);
        if let Some(path) = &self.path {
            maapetit_storage::write_atomic(path, serde_json::to_vec(&next)?)?;
        }
        state.active = next;
        Ok(())
    }

    /// Invalidate the previous unused code.
    pub fn issue(&self) -> String {
        let code = secret();
        self.registry
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .pair = Some((code.clone(), Instant::now() + Duration::from_secs(600)));
        code
    }
    /// Close existing sockets and deny further requests during shutdown.
    pub fn close(&self) {
        let mut state = self
            .registry
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.closed = true;
        state.pair = None;
        state.active.clear();
    }
    /// List paired devices without disclosing credentials or verifiers.
    pub(super) fn list(&self, caller: Option<&str>) -> SessionSnapshot {
        let state = self
            .registry
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let now = Instant::now();
        let caller = caller.map(verifier);
        let mut visible: Vec<_> = state
            .active
            .iter()
            .map(|(key, v)| SessionInfo {
                id: v.id.clone(),
                device: v.device.clone(),
                current: Some(key) == caller.as_ref(),
                paired_at: v.paired_at,
            })
            .collect();
        visible.sort_by_key(|v| v.paired_at);
        SessionSnapshot {
            devices: visible,
            pairing_seconds_left: state.pair.as_ref().and_then(|(_, until)| {
                until.checked_duration_since(now).map(|time| time.as_secs())
            }),
        }
    }
    /// Dropping the sender also closes existing WebSocket leases.
    pub(super) fn revoke(&self, id: &str) -> io::Result<()> {
        let mut state = self
            .registry
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.update(&mut state, |active| {
            active.retain(|_, v| id != "all" && v.id != id)
        })
    }
    fn redeem(&self, code: &str, device: &str) -> Result<String, StatusCode> {
        let mut state = self
            .registry
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state
            .cooldown
            .is_some_and(|deadline| deadline > Instant::now())
        {
            return Err(StatusCode::UNAUTHORIZED);
        }
        let (expected, until) = state.pair.as_ref().ok_or(StatusCode::UNAUTHORIZED)?;
        let now = Instant::now();
        if state.closed || now >= *until || !bool::from(expected.as_bytes().ct_eq(code.as_bytes()))
        {
            state.failures += 1;
            if state.failures >= 10 {
                state.failures = 0;
                state.cooldown = Some(now + Duration::from_secs(5));
            }
            return Err(StatusCode::UNAUTHORIZED);
        }
        state.failures = 0;
        state.cooldown = None;
        let session = secret();
        self.update(&mut state, |active| {
            active.insert(
                verifier(&session),
                Active {
                    id: secret(),
                    device: device.chars().take(128).collect(),
                    paired_at: SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_secs(),
                    tx: revocation(),
                    renewal: heartbeat(),
                },
            );
        })
        .map_err(storage_error)?;
        state.pair = None;
        self.redeemed.notify_one();
        Ok(session)
    }
    fn lease(&self, key: &str) -> Option<Lease> {
        let state = self.registry.lock().ok()?;
        let active = state.active.get(&verifier(key))?;
        Some(Lease {
            revoked: active.tx.subscribe(),
            renewal: active.renewal.clone(),
        })
    }
}

fn storage_error(error: io::Error) -> StatusCode {
    log::error!("Could not save paired Web devices: {error}");
    StatusCode::INTERNAL_SERVER_ERROR
}

/// Non-browser clients can present the same revocable session as a bearer credential.
fn credential(headers: &HeaderMap) -> Option<&str> {
    if let Some(value) = headers.get(header::AUTHORIZATION) {
        return value.to_str().ok()?.strip_prefix("Bearer ");
    }
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .find_map(|s| s.trim().strip_prefix("maapetit_session="))
}
/// Reject requests before any business extractor runs.
pub(super) async fn require(
    State(state): State<WebState>,
    mut request: Request,
    next: Next,
) -> axum::response::Response {
    let key = credential(request.headers());
    let Some(lease) = key.and_then(|key| state.sessions.lease(key)) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    request.extensions_mut().insert(lease);
    let mut response = next.run(request).await;

    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}
/// Pairing is deliberately separate from protected business routes.
pub(super) async fn login(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(code): Json<String>,
) -> axum::response::Response {
    match state.sessions.redeem(
        &code,
        headers
            .get(header::USER_AGENT)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("API"),
    ) {
        Ok(key) => (
            StatusCode::NO_CONTENT,
            [
                (header::SET_COOKIE, cookie(&key)),
                (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
            ],
        )
            .into_response(),
        Err(status) => status.into_response(),
    }
}

/// Refresh the browser cookie without turning bearer authentication into a cookie.
pub(super) async fn browser_heartbeat(headers: HeaderMap) -> axum::response::Response {
    let mut response = Json(serde_json::json!({ "ok": true })).into_response();
    if !headers.contains_key(header::AUTHORIZATION) {
        if let Some(key) = credential(&headers) {
            response
                .headers_mut()
                .insert(header::SET_COOKIE, cookie(key));
        }
    }
    response
}

// Browser retention rolls forward with use. The host has no time-based device expiry.
fn cookie(key: &str) -> HeaderValue {
    let mut value = HeaderValue::from_str(&format!(
        "maapetit_session={key}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=31536000"
    ))
    .expect("URL-safe credential");
    value.set_sensitive(true);
    value
}

/// List active browsers, including the caller.
pub(super) async fn list(State(state): State<WebState>, headers: HeaderMap) -> impl IntoResponse {
    Json(state.sessions.list(credential(&headers)).devices)
}

#[derive(serde::Deserialize)]
pub(super) struct Revocation {
    id: String,
}

/// Remove one device or all sessions without issuing a new credential.
pub(super) async fn revoke(
    State(state): State<WebState>,
    Json(target): Json<Revocation>,
) -> StatusCode {
    match state.sessions.revoke(&target.id) {
        Ok(()) => StatusCode::NO_CONTENT,
        Err(err) => storage_error(err),
    }
}

/// Revoke the current browser session, including upgraded connections.
pub(super) async fn logout(
    State(state): State<WebState>,
    headers: HeaderMap,
) -> axum::response::Response {
    let Some(key) = credential(&headers) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let mut registry = state
        .sessions
        .registry
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Err(err) = state.sessions.update(&mut registry, |active| {
        active.remove(&verifier(key));
    }) {
        return storage_error(err).into_response();
    }
    (
        StatusCode::NO_CONTENT,
        [(
            header::SET_COOKIE,
            "maapetit_session=; HttpOnly; SameSite=Strict; Path=/api; Max-Age=0",
        )],
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use tower::ServiceExt;

    #[tokio::test(start_paused = true)]
    async fn pairing_survives_restart_but_codes_and_revoked_devices_do_not() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("devices.json");
        let open = || Sessions::open(path.clone()).unwrap();
        let original = open();
        let first = original.redeem(&original.issue(), "first").unwrap();
        let second = original.redeem(&original.issue(), "second").unwrap();
        let unused = original.issue();
        let stored = std::fs::read_to_string(&path).unwrap();
        for secret in [&first, &second, &unused] {
            assert!(!stored.contains(secret));
        }
        let lease = original.lease(&first).unwrap();
        tokio::time::advance(Duration::from_secs(86400)).await;
        assert!(original.lease(&first).is_some());
        let pending = original.issue();
        original.close();
        lease.expired().await;
        let restored = open();
        assert!(restored.redeem(&pending, "third").is_err());
        assert!(restored.lease(&first).is_some());
        let id = restored
            .list(Some(&first))
            .devices
            .into_iter()
            .find(|row| row.current)
            .unwrap()
            .id;
        restored.revoke(&id).unwrap();
        restored.close();
        let next = open();
        assert!(next.lease(&first).is_none());
        assert!(next.lease(&second).is_some());
        next.revoke("all").unwrap();
        assert!(open().list(None).devices.is_empty());
    }

    #[test]
    fn failed_write_keeps_code_and_does_not_claim_revocation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("devices.json");
        let sessions = Sessions::open(path.clone()).unwrap();
        let code = sessions.issue();
        std::fs::create_dir(&path).unwrap();
        assert_eq!(
            sessions.redeem(&code, "browser"),
            Err(StatusCode::INTERNAL_SERVER_ERROR)
        );
        assert!(sessions.list(None).devices.is_empty());
        std::fs::remove_dir(&path).unwrap();
        let key = sessions.redeem(&code, "browser").unwrap();
        std::fs::rename(&path, dir.path().join("saved")).unwrap();
        std::fs::create_dir(path).unwrap();
        assert!(sessions.revoke("all").is_err());
        assert!(sessions.lease(&key).is_some());
    }

    #[tokio::test(start_paused = true)]
    async fn only_the_original_session_and_run_extend_preparation() {
        let sessions = Sessions::default();
        let connect = || {
            let key = sessions.redeem(&sessions.issue(), "test").unwrap();
            sessions.lease(&key).unwrap()
        };
        let owner = connect();
        let other = connect();
        let start = Instant::now();
        let timeout = owner.clone().preparation_expired("run".into());
        let heartbeat = async {
            tokio::time::sleep(Duration::from_secs(60)).await;
            owner.renew("run".into());
            tokio::time::sleep(Duration::from_secs(60)).await;
            owner.renew("previous".into());
            other.renew("run".into());
        };
        tokio::join!(timeout, heartbeat);
        assert_eq!(start.elapsed().as_secs(), 150);
    }

    #[tokio::test]
    async fn lan_http_pairing_accepts_default_port_and_issues_a_browser_cookie() {
        let sessions = Arc::new(Sessions::default());
        let mut state = state(sessions.clone());
        state.allow_lan_access = true;
        state.actual_port = 80;
        let request = axum::http::Request::post("/api/session/pair")
            .header("host", "192.168.1.50")
            .header("origin", "http://192.168.1.50")
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::to_string(&sessions.issue()).unwrap(),
            ))
            .unwrap();
        let response = router(state).oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        let cookie = response.headers()["set-cookie"].to_str().unwrap();
        assert!(cookie.contains("HttpOnly; SameSite=Strict; Path=/api"));
        assert!(!cookie.contains("Secure"));
    }

    #[tokio::test]
    async fn notification_history_requires_a_live_session_and_is_read_only() {
        let sessions = Arc::new(Sessions::default());
        let key = sessions.redeem(&sessions.issue(), "browser").unwrap();
        let api = router(state(sessions.clone()));
        let request = |method, origin| {
            axum::http::Request::builder()
                .method(method)
                .uri("/api/notifications/history")
                .header("host", "127.0.0.1:12701")
                .header("origin", origin)
                .header("cookie", format!("maapetit_session={key}"))
                .body(Body::empty())
                .unwrap()
        };
        let valid = "http://127.0.0.1:12701";
        let response = api.clone().oneshot(request("GET", valid)).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["cache-control"], "no-store");
        let body = axum::body::to_bytes(response.into_body(), 1024).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
            serde_json::json!({"automatic": [], "tests": []})
        );
        let response = api.clone().oneshot(request("POST", valid)).await.unwrap();
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
        let response = api.clone().oneshot(request("GET", "https://invalid.test")).await.unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        sessions.revoke("all").unwrap();
        let response = api.oneshot(request("GET", valid)).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn http2_reaches_session_authentication() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let sessions = Arc::new(Sessions::default());
        let key = sessions.redeem(&sessions.issue(), "browser").unwrap();
        let mut state = state(sessions);
        state.actual_port = addr.port();
        state.allow_lan_access = true;
        let server = tokio::spawn(async move { axum::serve(listener, router(state)).await });
        let client = reqwest::Client::builder()
            .no_proxy()
            .http2_prior_knowledge()
            .timeout(std::time::Duration::from_secs(5))
            .build()
            .unwrap();
        let url = format!("http://{addr}/api/heartbeat");
        let response = client.get(&url).send().await.unwrap();
        assert_eq!(response.version(), reqwest::Version::HTTP_2);
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        let response = client
            .get(url)
            .header("cookie", format!("maapetit_session={key}"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        server.abort();
    }

    fn state(sessions: Arc<Sessions>) -> WebState {
        WebState {
            restart: Arc::default(),
            sessions,
            actual_port: 12701,
            allow_lan_access: false,
            app_config: Arc::new(AppConfigState::open(
                std::path::Path::new("missing"),
                std::path::Path::new("missing"),
            )),
            maa_state: Arc::default(),
            events: Arc::new(EventBus::new(16)),
            aggregator: Arc::new(AggregatorState::new(None).unwrap()),
        }
    }

    #[tokio::test]
    async fn http2_uses_authority_and_all_cookie_fields() {
        let sessions = Arc::new(Sessions::default());
        let key = sessions.redeem(&sessions.issue(), "browser").unwrap();
        let mut state = state(sessions);
        state.allow_lan_access = true;
        let api = router(state);
        let request = |host: Option<&str>| {
            let mut builder = axum::http::Request::builder()
                .version(axum::http::Version::HTTP_2)
                .uri("https://127.0.0.1:12701/api/heartbeat")
                .header("origin", "https://127.0.0.1:12701")
                .header("cookie", "other=1")
                .header("cookie", format!("maapetit_session={key}"));
            if let Some(host) = host {
                builder = builder.header("host", host);
            }
            builder.body(Body::empty()).unwrap()
        };
        let response = api.clone().oneshot(request(None)).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()["access-control-allow-origin"],
            "https://127.0.0.1:12701"
        );
        let response = api.oneshot(request(Some("localhost:12701"))).await.unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn pairing_is_single_use_and_revocation_ends_leases() {
        let sessions = Arc::new(Sessions::default());
        let api = router(state(sessions.clone()));
        for &(method, path) in ENDPOINTS.iter().chain(maa::ENDPOINTS) {
            let route = path
                .replace(":id", "test")
                .replace(":task_id", "42")
                .replace(":hold_id", "42");
            let request = axum::http::Request::builder()
                .method(method.to_ascii_uppercase().as_str())
                .uri(format!("/api{route}"))
                .header("host", "127.0.0.1:12701")
                .body(Body::empty())
                .unwrap();
            assert_eq!(
                api.clone().oneshot(request).await.unwrap().status(),
                StatusCode::UNAUTHORIZED,
                "{route}"
            );
        }
        let code = sessions.issue();
        assert!(sessions.list(None).pairing_seconds_left.is_some());
        let key = sessions.redeem(&code, "browser").unwrap();
        assert!(sessions.list(None).pairing_seconds_left.is_none());
        assert!(sessions.redeem(&code, "browser").is_err());
        let lease = sessions.lease(&key).unwrap();
        for path in [
            "/api/local-file?path=interface.json",
            "/api/restart-as-admin",
        ] {
            let request = axum::http::Request::builder()
                .uri(path)
                .header("host", "127.0.0.1:12701")
                .header("cookie", format!("maapetit_session={key}"))
                .body(Body::empty())
                .unwrap();
            assert_eq!(
                api.clone().oneshot(request).await.unwrap().status(),
                StatusCode::NOT_FOUND
            );
        }
        let request = axum::http::Request::builder()
            .method("DELETE")
            .uri("/api/session")
            .header("host", "127.0.0.1:12701")
            .header("cookie", format!("maapetit_session={key}"))
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            api.oneshot(request).await.unwrap().status(),
            StatusCode::NO_CONTENT
        );
        tokio::time::timeout(Duration::from_secs(1), lease.expired())
            .await
            .unwrap();
        assert!(sessions.lease(&key).is_none());
    }

    #[tokio::test]
    async fn revoke_one_device_without_disclosing_keys_or_disconnecting_neighbors() {
        let sessions = Sessions::default();
        let first = sessions.redeem(&sessions.issue(), "one").unwrap();
        let second = sessions.redeem(&sessions.issue(), "two").unwrap();
        let visible = sessions.list(Some(&first)).devices;
        assert!(!serde_json::to_string(&visible).unwrap().contains(&first));
        let lease = sessions.lease(&first).unwrap();
        sessions
            .revoke(&visible.iter().find(|v| v.current).unwrap().id)
            .unwrap();
        tokio::time::timeout(Duration::from_secs(1), lease.expired())
            .await
            .unwrap();
        assert!(sessions.lease(&first).is_none());
        assert!(sessions.lease(&second).is_some());
        sessions.revoke("all").unwrap();
        assert!(sessions.list(None).devices.is_empty());
    }
}
