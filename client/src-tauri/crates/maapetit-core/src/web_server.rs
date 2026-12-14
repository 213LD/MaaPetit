//! Web 服务器
//!
//! 基于 axum 提供 HTTP API，供浏览器客户端（本机/局域网/公网）访问。
//! 与 Tauri invoke IPC 并列，实现同一套后端状态的双通道访问。

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Query, Request, State,
    },
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
#[cfg(not(debug_assertions))]
use rust_embed::RustEmbed;
use tower_http::cors::{AllowOrigin, CorsLayer};

use crate::commands::{
    aggregator::{AggregatorError, AggregatorFetchRequest, AggregatorMutateRequest, AggregatorState},
    app_config::AppConfigState,
    maa_agent::{start_tasks_impl, stop_agent_if_current, TaskStart},
    maa_core::{
        connect_controller_impl, destroy_instance_impl, diagnose_win32_windows_impl,
        find_adb_devices_impl, find_gamescope_instances_impl, find_win32_windows_impl,
        find_wlroots_sockets_impl,
        get_cached_image_impl, load_resource_impl, override_pipeline_impl, post_click_impl,
        post_screencap_impl, release_controller_impl, run_task_impl, stop_task_impl,
        ReleaseControllerOutcome,
    },
    types::{AgentConfig, ControllerConfig, ControllerInfo, MaaState, TaskConfig},
    utils::{emit_callback_event, emit_config_changed, emit_state_changed, normalize_path},
    window_hold::{acquire_window_hold, release_window_hold},
};
use crate::events::EventBus;

/// 外部宿主注入的“以管理员权限重启”回调（桌面壳挂载；无头模式可为 `None`）。
pub type RestartAsAdminHook = Arc<dyn Fn() -> Result<(), String> + Send + Sync>;

/// Web 服务器默认监听端口
pub const DEFAULT_PORT: u16 = 12701;
/// 端口搜索范围上限
const MAX_PORT_ATTEMPTS: u16 = 10;

/// 全局存储 Web 服务器是否已启用（由配置控制，默认关闭以缩小本地攻击面）
static WEB_SERVER_ENABLED: AtomicBool = AtomicBool::new(false);

/// 绑定成功后同时发布实际端口和监听范围，避免混用待重启的配置。
static LISTENER: Mutex<Option<(u16, bool)>> = Mutex::new(None);

/// 获取 Web 服务器是否已启用
pub fn is_web_server_enabled() -> bool {
    WEB_SERVER_ENABLED.load(Ordering::Relaxed)
}

/// 设置 Web 服务器启用状态
pub fn set_web_server_enabled(value: bool) {
    WEB_SERVER_ENABLED.store(value, Ordering::Relaxed);
}

/// 获取 Web 服务器实际监听端口（0 表示尚未启动或启动失败）
pub fn get_actual_port() -> u16 {
    LISTENER.lock().unwrap().map_or(0, |(port, _)| port)
}

/// Web 服务器生命周期控制：支持在应用退出或重启前同步触发停服并等待监听套接字关闭，
/// 避免新拉起的进程在旧进程退出前抢绑同一端口时被迫回退到 `port + 1`。
#[derive(Default)]
struct ServerLifecycleState {
    running: bool,
    shutdown_requested: bool,
    shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

struct ServerLifecycle {
    state: Mutex<ServerLifecycleState>,
    stopped: Condvar,
}

impl ServerLifecycle {
    fn new() -> Self {
        Self {
            state: Mutex::new(ServerLifecycleState::default()),
            stopped: Condvar::new(),
        }
    }

    /// 标记服务器开始运行并返回停服信号接收端；若停服已被提前请求则返回 None。
    fn register(&self) -> Option<(tokio::sync::oneshot::Receiver<()>, ServerRunningGuard<'_>)> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.shutdown_requested {
            return None;
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        guard.running = true;
        guard.shutdown_tx = Some(tx);
        Some((rx, ServerRunningGuard { lifecycle: self }))
    }

    /// 触发停服并等待监听套接字释放（最多等待 `timeout`）。可重复安全调用。
    fn shutdown(&self, timeout: Duration) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.shutdown_requested = true;
        if let Some(tx) = guard.shutdown_tx.take() {
            let _ = tx.send(());
        }
        let deadline = Instant::now() + timeout;
        while guard.running {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                log::warn!("Timed out waiting for web server shutdown");
                break;
            };
            let (next_guard, wait_res) = self
                .stopped
                .wait_timeout(guard, remaining)
                .unwrap_or_else(|e| e.into_inner());
            guard = next_guard;
            if wait_res.timed_out() && guard.running {
                log::warn!("Timed out waiting for web server shutdown");
                break;
            }
        }
        *LISTENER.lock().unwrap() = None;
    }
}

struct ServerRunningGuard<'a> {
    lifecycle: &'a ServerLifecycle,
}

impl Drop for ServerRunningGuard<'_> {
    fn drop(&mut self) {
        *LISTENER.lock().unwrap() = None;
        let mut guard = self
            .lifecycle
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.running = false;
        guard.shutdown_tx = None;
        self.lifecycle.stopped.notify_all();
    }
}

static SERVER_LIFECYCLE: OnceLock<ServerLifecycle> = OnceLock::new();

fn server_lifecycle() -> &'static ServerLifecycle {
    SERVER_LIFECYCLE.get_or_init(ServerLifecycle::new)
}

/// 停止内置 Web 服务器并等待监听端口释放（退出 / 重启前调用）。
pub fn shutdown_web_server() {
    server_lifecycle().shutdown(Duration::from_secs(2));
}

/// 创建并绑定不可被子进程继承的异步 TcpListener。
///
/// `tokio::net::TcpListener::bind` 在 Windows 下经由 `mio` 调用 `WinSock::socket()`，
/// 默认未设置 `WSA_FLAG_NO_HANDLE_INHERIT`，导致监听套接字及其 `accept` 的连接句柄
/// 会在 `Command::spawn()`（如 Agent 子进程或 `tauri::process::restart()` 拉起的新进程）
/// 时被子进程继承；只要任一子进程尚未退出，原端口就会永久滞留在 `LISTENING` 状态，
/// 造成客户端每次重启都被迫回退到 `port + 1` 且无法退回。
///
/// 改用 `std::net::TcpListener::bind`（Windows 底层原子使用 `WSA_FLAG_NO_HANDLE_INHERIT`，
/// Unix 使用 `SOCK_CLOEXEC`），并在 Windows 下额外清除 `HANDLE_FLAG_INHERIT` 后转为非阻塞
/// `tokio::net::TcpListener`。
fn bind_non_inheritable_listener(addr: SocketAddr) -> std::io::Result<tokio::net::TcpListener> {
    let std_listener = std::net::TcpListener::bind(addr)?;
    #[cfg(windows)]
    disable_socket_inheritance(&std_listener)?;
    std_listener.set_nonblocking(true)?;
    tokio::net::TcpListener::from_std(std_listener)
}

#[cfg(windows)]
fn disable_socket_inheritance(listener: &std::net::TcpListener) -> std::io::Result<()> {
    use std::os::windows::io::AsRawSocket;
    use windows::Win32::Foundation::{
        SetHandleInformation, HANDLE, HANDLE_FLAGS, HANDLE_FLAG_INHERIT,
    };

    let raw = listener.as_raw_socket() as *mut std::ffi::c_void;
    unsafe {
        SetHandleInformation(HANDLE(raw), HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(0))
            .map_err(|e| std::io::Error::from_raw_os_error(e.code().0))?;
    }
    Ok(())
}

/// 探测本机局域网 IP（UDP 连接不发送数据，仅通过路由表推导本地地址）
static LOCAL_LAN_IP: OnceLock<Option<String>> = OnceLock::new();

fn detect_local_ip() -> Option<Ipv4Addr> {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("223.5.5.5:80").ok()?;
    match socket.local_addr().ok()?.ip() {
        IpAddr::V4(ip) => Some(ip),
        IpAddr::V6(_) => None,
    }
}

// 仅供 Origin 校验使用，设置页单独查询当前网卡。
fn get_local_ip() -> Option<&'static str> {
    LOCAL_LAN_IP
        .get_or_init(|| detect_local_ip().map(|ip| ip.to_string()))
        .as_deref()
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebServerInfo {
    running: bool,
    port: Option<u16>,
    allow_lan_access: bool,
    lan_addresses: Vec<LanAddress>,
}

#[derive(serde::Serialize)]
struct LanAddress {
    ip: Ipv4Addr,
    name: String,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum AddressTier {
    EthernetOrWifi,
    UnknownPrivate,
    VirtualPrivate,
    Other,
    LinkLocalOrTest,
}

impl LanAddress {
    fn tier(&self) -> AddressTier {
        let ip = self.ip;
        if !ip.is_private() {
            return if ip.is_link_local()
                || ip.is_documentation()
                || matches!(ip.octets(), [198, 18 | 19, ..])
            {
                AddressTier::LinkLocalOrTest
            } else {
                AddressTier::Other
            };
        }

        // sysinfo 只提供接口名，名称仅用于推荐，不据此排除任何网卡。
        let name = self.name.trim().to_ascii_lowercase();
        if [
            "vethernet", "veth", "hyper-v", "wsl", "vmware", "vmnet", "vbox",
            "virtualbox", "docker", "br-", "virbr", "tun", "tap", "wireguard",
        ]
        .iter()
        .any(|prefix| name.starts_with(prefix))
            || name.contains("virtual")
        {
            return AddressTier::VirtualPrivate;
        }
        if [
            "ethernet", "以太网", "乙太網路", "wi-fi", "wifi", "wlan", "无线局域网",
            "eth", "enp", "eno", "ens", "enx", "wlp", "wlx",
        ]
        .iter()
        .any(|prefix| name.starts_with(prefix))
        {
            return AddressTier::EthernetOrWifi;
        }
        AddressTier::UnknownPrivate
    }
}

fn rank_addresses(mut addresses: Vec<LanAddress>, route: Option<Ipv4Addr>) -> Vec<LanAddress> {
    // Windows 上 sysinfo 会跳过无硬件地址的网卡，补回可确认的出口地址。
    if let Some(ip) = route.filter(|ip| !addresses.iter().any(|a| a.ip == *ip)) {
        addresses.push(LanAddress {
            ip,
            name: String::new(),
        });
    }
    addresses.retain(|a| !a.ip.is_loopback() && (1..224).contains(&a.ip.octets()[0]));
    // 出口可能是 TUN。仅在同一优先级内优先选出口地址。
    addresses.sort_by_cached_key(|a| (a.tier(), Some(a.ip) != route, a.ip, a.name.clone()));
    // 同一 IP 出现在不同优先级时可能不相邻，只保留排名最高的接口。
    let mut seen = std::collections::HashSet::new();
    addresses.retain(|a| seen.insert(a.ip));
    addresses
}

pub fn web_server_info() -> WebServerInfo {
    let listener = *LISTENER.lock().unwrap();
    let allow_lan_access = listener.is_some_and(|(_, lan)| lan);
    let mut addresses = Vec::new();
    if allow_lan_access {
        for (name, interface) in &sysinfo::Networks::new_with_refreshed_list() {
            for network in interface.ip_networks() {
                if let IpAddr::V4(ip) = network.addr {
                    addresses.push(LanAddress {
                        ip,
                        name: name.clone(),
                    });
                }
            }
        }
        addresses = rank_addresses(addresses, detect_local_ip());
    }
    WebServerInfo {
        running: listener.is_some(),
        port: listener.map(|(port, _)| port),
        allow_lan_access,
        lan_addresses: addresses,
    }
}

#[cfg(test)]
mod address_tests {
    use super::*;

    fn address(name: &str, ip: &str) -> LanAddress {
        LanAddress {
            name: name.to_owned(),
            ip: ip.parse().unwrap(),
        }
    }

    #[test]
    fn ethernet_precedes_vethernet_even_when_the_virtual_adapter_is_the_route() {
        for route in [None, Some(Ipv4Addr::new(172, 20, 0, 1))] {
            let ranked = rank_addresses(
                vec![
                    address("vEthernet (WSL)", "172.20.0.1"),
                    address("以太网", "192.168.1.5"),
                    address("Office", "10.0.0.1"),
                ],
                route,
            );
            let names: Vec<_> = ranked.iter().map(|a| a.name.as_str()).collect();
            assert_eq!(names, ["以太网", "Office", "vEthernet (WSL)"]);
        }
    }

    #[test]
    fn physical_adapters_use_route_before_ip_and_keep_the_best_duplicate() {
        let ranked = rank_addresses(
            vec![
                address("docker0", "172.18.0.5"),
                address("enp3s0", "10.0.0.2"),
                address("Wi-Fi", "172.18.0.5"),
                address("VMware Network Adapter VMnet8", "192.168.0.1"),
            ],
            Some(Ipv4Addr::new(172, 18, 0, 5)),
        );
        let names: Vec<_> = ranked.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(names, ["Wi-Fi", "enp3s0", "VMware Network Adapter VMnet8"]);
    }

    #[test]
    fn recovers_missing_route_but_never_offers_loopback() {
        let ip = Ipv4Addr::new(192, 168, 1, 2);
        assert_eq!(rank_addresses(vec![], Some(ip))[0].ip, ip);
        assert!(rank_addresses(vec![], Some(Ipv4Addr::LOCALHOST)).is_empty());
        assert!(rank_addresses(vec![], None).is_empty());
    }

    #[test]
    fn prefers_private_route_and_keeps_alternatives_in_stable_order() {
        let ips = [
            "198.18.0.1",
            "10.0.0.2",
            "192.168.0.5",
            "10.0.0.2",
            "127.0.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "255.255.255.255",
            "100.64.0.2",
        ];
        for route in ["192.168.0.5", "198.18.0.1"] {
            let candidates = ips
                .iter()
                .map(|ip| LanAddress {
                    ip: ip.parse().unwrap(),
                    name: ip.to_string(),
                })
                .collect();
            let ranked = rank_addresses(candidates, route.parse().ok());
            let names: Vec<_> = ranked.iter().map(|a| a.name.as_str()).collect();
            let mut expected = ["10.0.0.2", "192.168.0.5", "100.64.0.2", "198.18.0.1"];
            if route == "192.168.0.5" {
                expected.swap(0, 1);
            }
            assert_eq!(names, expected);
        }
    }
}

/// 编译时嵌入的前端构建产物（../../../dist 目录，即 client/dist）
/// release 构建时由 beforeBuildCommand (`pnpm build`) 生成
#[cfg(not(debug_assertions))]
#[derive(RustEmbed)]
#[folder = "../../../dist"]
struct FrontendAssets;

/// dev 构建中，Vite dev server 的地址（与 tauri.conf.json devUrl 保持一致）
#[cfg(debug_assertions)]
const VITE_DEV_URL: &str = "http://localhost:1420";

/// dev 模式专用：将前端静态资源请求反向代理到 Vite dev server，
/// 从而获得实时 HMR 而无需重新编译 Rust。
#[cfg(debug_assertions)]
async fn serve_vite_proxy(uri: axum::http::Uri) -> impl IntoResponse {
    let path = uri.path_and_query().map(|pq| pq.as_str()).unwrap_or("/");
    let url = format!("{}{}", VITE_DEV_URL, path);

    match reqwest::get(&url).await {
        Ok(resp) => {
            let status = axum::http::StatusCode::from_u16(resp.status().as_u16())
                .unwrap_or(axum::http::StatusCode::OK);
            let content_type = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/octet-stream")
                .to_string();
            let body = resp.bytes().await.unwrap_or_default().to_vec();
            (status, [(header::CONTENT_TYPE, content_type)], body).into_response()
        }
        Err(_) => {
            // Vite dev server 尚未就绪时返回自动刷新页面
            (
                StatusCode::SERVICE_UNAVAILABLE,
                [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                b"<html><body><p>Waiting for Vite dev server...</p>\
                  <script>setTimeout(()=>location.reload(),2000)</script></body></html>"
                    .to_vec(),
            )
                .into_response()
        }
    }
}

fn mime_from_extension(ext: &str) -> &'static str {
    match ext {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "json" | "jsonc" => "application/json; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        "md" => "text/markdown; charset=utf-8",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "bmp" => "image/bmp",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

#[cfg(not(debug_assertions))]
fn guess_mime(path: &str) -> &'static str {
    mime_from_extension(path.rsplit('.').next().unwrap_or(""))
}

/// 从内嵌资源提供前端文件，支持 SPA 路由回退（未匹配路径返回 index.html）
#[cfg(not(debug_assertions))]
async fn serve_embedded(uri: axum::http::Uri) -> impl IntoResponse {
    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };

    if let Some(file) = FrontendAssets::get(path) {
        return (
            StatusCode::OK,
            [(header::CONTENT_TYPE, guess_mime(path))],
            file.data.into_owned(),
        )
            .into_response();
    }

    // SPA fallback: 非文件路径一律返回 index.html，由前端路由接管
    if let Some(file) = FrontendAssets::get("index.html") {
        return (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
            file.data.into_owned(),
        )
            .into_response();
    }

    StatusCode::NOT_FOUND.into_response()
}

/// axum 应用共享状态
#[derive(Clone)]
struct WebState {
    aggregator: Arc<AggregatorState>,
    app_config: Arc<AppConfigState>,
    maa_state: Arc<MaaState>,
    events: Arc<EventBus>,
    on_restart_as_admin: Option<RestartAsAdminHook>,
    actual_port: u16,
    allow_lan_access: bool,
}

fn is_loopback_host(host: &str) -> bool {
    let trimmed = host.trim_start_matches('[').trim_end_matches(']');
    trimmed.eq_ignore_ascii_case("localhost") || trimmed == "127.0.0.1" || trimmed == "::1"
}

fn is_lan_host(host: &str) -> bool {
    let trimmed = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = trimmed.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => {
                let octets = v4.octets();
                v4.is_private()
                    || v4.is_loopback()
                    || v4.is_link_local()
                    || (octets[0] == 100 && (64..=127).contains(&octets[1]))
            }
            IpAddr::V6(v6) => {
                let first = v6.segments()[0];
                v6.is_loopback() || (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80
            }
        };
    }
    trimmed.to_ascii_lowercase().ends_with(".local")
        || get_local_ip().is_some_and(|lan| trimmed.eq_ignore_ascii_case(lan))
}

/// 校验浏览器 Origin 是否在允许的本地/Tauri/局域网白名单内。
fn is_allowed_origin(
    origin: &str,
    request_host: Option<&str>,
    actual_port: u16,
    allow_lan_access: bool,
) -> bool {
    // Tauri WebView 内嵌源（macOS/Linux: tauri://localhost；Windows WebView2: http(s)://tauri.localhost）
    if origin.eq_ignore_ascii_case("tauri://localhost")
        || origin.eq_ignore_ascii_case("http://tauri.localhost")
        || origin.eq_ignore_ascii_case("https://tauri.localhost")
    {
        return true;
    }

    let Ok(uri) = origin.parse::<axum::http::Uri>() else {
        return false;
    };
    let Some(scheme) = uri.scheme_str() else {
        return false;
    };
    if !matches!(scheme, "http" | "https") {
        return false;
    }
    let Some(authority) = uri.authority() else {
        return false;
    };
    let origin_host = authority.host();
    if origin_host.is_empty() {
        return false;
    }
    if uri.query().is_some() || !matches!(uri.path(), "" | "/") {
        return false;
    }

    let origin_port = uri
        .port_u16()
        .unwrap_or(if scheme == "https" { 443 } else { 80 });
    let is_dev_vite_port = cfg!(debug_assertions) && scheme == "http" && origin_port == 1420;
    let port_matches = (actual_port > 0 && origin_port == actual_port) || is_dev_vite_port;

    if is_loopback_host(origin_host) {
        return port_matches;
    }

    if allow_lan_access && port_matches && is_lan_host(origin_host) {
        let Some(host_header) = request_host else {
            return false;
        };
        if authority.as_str().eq_ignore_ascii_case(host_header) {
            return true;
        }
        if is_dev_vite_port {
            return host_header
                .parse::<axum::http::uri::Authority>()
                .ok()
                .is_some_and(|backend| origin_host.eq_ignore_ascii_case(backend.host()));
        }
    }

    false
}

fn is_allowed_origin_value(
    origin: &HeaderValue,
    headers: &HeaderMap,
    actual_port: u16,
    allow_lan_access: bool,
) -> bool {
    let Ok(origin_str) = origin.to_str() else {
        return false;
    };
    let request_host = headers.get(header::HOST).and_then(|v| v.to_str().ok());
    is_allowed_origin(origin_str, request_host, actual_port, allow_lan_access)
}

fn is_api_request_origin_allowed(
    method: &Method,
    headers: &HeaderMap,
    actual_port: u16,
    allow_lan_access: bool,
) -> bool {
    if let Some(origin) = headers.get(header::ORIGIN) {
        return is_allowed_origin_value(origin, headers, actual_port, allow_lan_access);
    }

    // 拦截不带 Origin 的跨站状态变更请求（例如浏览器 simple POST / 表单 CSRF）
    let is_state_changing = matches!(
        *method,
        Method::POST | Method::PUT | Method::DELETE | Method::PATCH
    );
    if is_state_changing {
        if let Some(fetch_site) = headers
            .get("sec-fetch-site")
            .and_then(|v| v.to_str().ok())
        {
            if fetch_site.eq_ignore_ascii_case("cross-site") {
                return false;
            }
        }
    }

    true
}

async fn enforce_api_origin(
    State(state): State<WebState>,
    req: Request,
    next: Next,
) -> axum::response::Response {
    if !is_api_request_origin_allowed(
        req.method(),
        req.headers(),
        state.actual_port,
        state.allow_lan_access,
    ) {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "拒绝来自未授权来源的跨域请求" })),
        )
            .into_response();
    }
    next.run(req).await
}

fn trusted_agent_configs_from_interface(interface: &serde_json::Value) -> Vec<AgentConfig> {
    let Some(agent_val) = interface.get("agent") else {
        return Vec::new();
    };
    if agent_val.is_array() {
        serde_json::from_value::<Vec<AgentConfig>>(agent_val.clone()).unwrap_or_default()
    } else if agent_val.is_object() {
        serde_json::from_value::<AgentConfig>(agent_val.clone())
            .map(|cfg| vec![cfg])
            .unwrap_or_default()
    } else {
        Vec::new()
    }
}

fn agent_config_matches(a: &AgentConfig, b: &AgentConfig) -> bool {
    let a_args = a.child_args.as_deref().unwrap_or(&[]);
    let b_args = b.child_args.as_deref().unwrap_or(&[]);
    a.child_exec == b.child_exec
        && a_args == b_args
        && a.identifier == b.identifier
        && a.timeout == b.timeout
}

/// HTTP 入口绝不执行客户端任意下发的 Agent 可执行文件；仅允许与当前 interface.json 声明完全一致的受信任 Agent。
fn resolve_http_agent_configs(
    requested: Option<Vec<AgentConfig>>,
    project_interface: Option<&serde_json::Value>,
) -> Result<Option<Vec<AgentConfig>>, &'static str> {
    let Some(requested_list) = requested else {
        return Ok(None);
    };
    if requested_list.is_empty() {
        return Ok(None);
    }

    let trusted = project_interface
        .map(trusted_agent_configs_from_interface)
        .unwrap_or_default();
    if trusted.is_empty() {
        return Err("当前配置未声明受信任的 Agent，拒绝通过 HTTP 启动自定义进程");
    }

    let mut matched = Vec::with_capacity(requested_list.len());
    for req in &requested_list {
        let Some(trusted_cfg) = trusted.iter().find(|t| agent_config_matches(req, t)) else {
            return Err("拒绝启动未在 interface.json 中声明的 Agent 配置");
        };
        matched.push(trusted_cfg.clone());
    }
    Ok(Some(matched))
}

fn is_path_within_base(candidate: &str, base_path: &str) -> bool {
    if candidate.trim().is_empty() || base_path.trim().is_empty() {
        return false;
    }
    let normalized_base = normalize_path(base_path);
    let candidate_path = std::path::Path::new(candidate);
    let resolved = if candidate_path.is_absolute() {
        normalize_path(candidate)
    } else {
        normalize_path(&normalized_base.join(candidate_path).to_string_lossy())
    };
    resolved.starts_with(&normalized_base)
}

fn is_controller_allowed_by_interface(
    config: &ControllerConfig,
    project_interface: Option<&serde_json::Value>,
) -> bool {
    let Some(controllers) = project_interface
        .and_then(|pi| pi.get("controller"))
        .and_then(|v| v.as_array())
    else {
        // interface 尚未加载时拒绝高风险的外部可执行文件控制器（Adb）
        return !matches!(config, ControllerConfig::Adb { .. });
    };

    let expected_type = match config {
        ControllerConfig::Adb { .. } => "Adb",
        ControllerConfig::Win32 { .. } => "Win32",
        ControllerConfig::MacOS { .. } => "MacOS",
        ControllerConfig::WlRoots { .. } => "WlRoots",
        ControllerConfig::Gamepad { .. } => "Gamepad",
        ControllerConfig::PlayCover { .. } => "PlayCover",
        ControllerConfig::Linux { .. } => "Linux",
    };

    controllers.iter().any(|entry| {
        entry
            .get("type")
            .and_then(|t| t.as_str())
            .is_some_and(|t| t.eq_ignore_ascii_case(expected_type))
    })
}

fn is_allowed_background_image_ext(ext: &str) -> bool {
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "ico"
    )
}

/// 启动 Web 服务器（在独立的 tokio 任务中运行，不阻塞宿主启动）
///
/// `allow_lan_access` 为 true 时绑定 0.0.0.0（局域网可访问），否则绑定 127.0.0.1（仅本机）。
pub async fn start_web_server(
    app_config: Arc<AppConfigState>,
    maa_state: Arc<MaaState>,
    events: Arc<EventBus>,
    aggregator: Arc<AggregatorState>,
    port: u16,
    allow_lan_access: bool,
    on_restart_as_admin: Option<RestartAsAdminHook>,
) {
    let Some((mut shutdown_rx, _running_guard)) = server_lifecycle().register() else {
        log::info!("Web server startup skipped because shutdown was already requested");
        return;
    };

    let (bind_host, bind_ip) = if allow_lan_access {
        ("0.0.0.0", IpAddr::V4(Ipv4Addr::UNSPECIFIED))
    } else {
        ("127.0.0.1", IpAddr::V4(Ipv4Addr::LOCALHOST))
    };

    // 端口绑定策略：
    // 1. 先对默认端口重试几次（处理开发热重载或重启瞬间旧进程尚未完全释放的瞬态冲突）
    // 2. 若仍失败，尝试后续端口（port+1, port+2, ...）
    let listener = {
        let mut result = None;

        // Phase 1: 重试默认端口（最多 3 次，间隔 1s）
        for attempt in 0..3 {
            if shutdown_rx.try_recv().is_ok() {
                log::info!("Web server bind aborted due to shutdown");
                return;
            }
            let addr = SocketAddr::new(bind_ip, port);
            match bind_non_inheritable_listener(addr) {
                Ok(l) => {
                    result = Some((l, port));
                    break;
                }
                Err(e) => {
                    log::warn!(
                        "Web server bind attempt {}/3 on port {}: {}, retrying in 1s...",
                        attempt + 1,
                        port,
                        e
                    );
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                        _ = &mut shutdown_rx => {
                            log::info!("Web server bind retry interrupted by shutdown");
                            return;
                        }
                    }
                }
            }
        }

        // Phase 2: 默认端口不可用，尝试递增端口
        if result.is_none() {
            for offset in 1..MAX_PORT_ATTEMPTS {
                if shutdown_rx.try_recv().is_ok() {
                    log::info!("Web server fallback bind aborted due to shutdown");
                    return;
                }
                let Some(try_port) = port.checked_add(offset) else {
                    break;
                };
                let addr = SocketAddr::new(bind_ip, try_port);
                match bind_non_inheritable_listener(addr) {
                    Ok(l) => {
                        result = Some((l, try_port));
                        break;
                    }
                    Err(e) => {
                        log::warn!("Web server port {} unavailable: {}", try_port, e);
                    }
                }
            }
        }

        result
    };

    let Some((listener, actual_port)) = listener else {
        log::error!(
            "Web server failed to bind on any port in range {}-{}",
            port,
            port.saturating_add(MAX_PORT_ATTEMPTS - 1)
        );
        return;
    };

    *LISTENER.lock().unwrap() = Some((actual_port, allow_lan_access));
    if actual_port != port {
        log::info!(
            "Web server listening on http://{}:{} (fallback from default port {})",
            bind_host,
            actual_port,
            port
        );
    } else {
        log::info!(
            "Web server listening on http://{}:{}",
            bind_host,
            actual_port
        );
    }

    let state = WebState {
        aggregator,
        app_config,
        maa_state,
        events,
        on_restart_as_admin,
        actual_port,
        allow_lan_access,
    };

    // API 路由（统一附加来源白名单校验，拦截跨站请求与简单 POST CSRF）
    let api_routes = Router::new()
        .route("/aggregator/fetch", post(handle_aggregator_fetch))
        .route("/aggregator/icon", get(handle_aggregator_icon))
        .route("/aggregator/mutate", post(handle_aggregator_mutate))
        .route("/aggregator/status", get(handle_aggregator_status))
        .route("/aggregator/cache/clear", post(handle_aggregator_clear))
        // 配置 & 接口
        .route("/interface", get(handle_get_interface))
        .route("/account-state", get(handle_get_account_state))
        .route("/redeem-codes", get(handle_get_redeem_codes_state))
        .route("/redeem-codes/status", post(handle_set_redeem_code_status))
        .route("/fishing-stats", get(handle_get_fishing_stats))
        .route("/fishing-stats/clear", post(handle_clear_fishing_stats))
        .route("/harvest-stats", get(handle_get_harvest_stats))
        .route("/harvest-stats/clear", post(handle_clear_harvest_stats))
        .route(
            "/config",
            get(handle_get_config)
                .put(handle_put_config)
                .post(handle_put_config),
        )
        .route("/config/secret-status", get(handle_get_config_secret_status))
        .route("/background-image", get(handle_get_background_image))
        // WebSocket 实时推送
        .route("/ws", get(handle_ws_upgrade))
        // Maa 状态查询
        .route("/maa/state", get(handle_get_maa_state))
        .route("/maa/initialized", get(handle_get_maa_initialized))
        // Maa 设备扫描
        .route("/maa/devices", get(handle_get_adb_devices))
        .route("/maa/windows", get(handle_get_win32_windows))
        .route("/maa/wlroots-sockets", get(handle_get_wlroots_sockets))
        .route(
            "/maa/gamescope-instances",
            get(handle_get_gamescope_instances),
        )
        // Maa 实例管理
        .route(
            "/maa/instances/:id",
            axum::routing::put(handle_create_instance).delete(handle_destroy_instance),
        )
        // Maa 实例操作（通过 instance_id 路径参数）
        .route(
            "/maa/instances/:id/connect",
            axum::routing::post(handle_connect_controller),
        )
        .route(
            "/maa/instances/:id/disconnect",
            axum::routing::post(handle_release_controller),
        )
        .route(
            "/maa/instances/:id/window-hold",
            axum::routing::post(handle_acquire_window_hold),
        )
        .route(
            "/maa/instances/:id/window-hold/:hold_id",
            axum::routing::delete(handle_release_window_hold),
        )
        .route(
            "/maa/instances/:id/resource/load",
            axum::routing::post(handle_load_resource),
        )
        .route(
            "/maa/instances/:id/tasks/run",
            axum::routing::post(handle_run_task),
        )
        .route(
            "/maa/instances/:id/tasks/start",
            axum::routing::post(handle_start_tasks),
        )
        .route(
            "/maa/instances/:id/tasks/stop",
            axum::routing::post(handle_stop_task),
        )
        .route(
            "/maa/instances/:id/tasks/:task_id/pipeline",
            axum::routing::post(handle_override_pipeline),
        )
        .route(
            "/maa/instances/:id/agent/stop",
            axum::routing::post(handle_stop_agent),
        )
        .route(
            "/maa/instances/:id/click",
            axum::routing::post(handle_post_click),
        )
        .route("/maa/instances/:id/screenshot", get(handle_get_screenshot))
        .route(
            "/maa/instances/:id/screenshot/subscribe",
            axum::routing::post(handle_screenshot_subscribe),
        )
        .route(
            "/maa/instances/:id/screenshot/unsubscribe",
            axum::routing::post(handle_screenshot_unsubscribe),
        )
        // 运行日志（跨刷新持久化）
        .route("/logs", get(handle_get_all_logs))
        .route(
            "/logs/:id",
            axum::routing::post(handle_push_log).delete(handle_clear_instance_logs),
        )
        // 心跳
        .route("/heartbeat", get(handle_heartbeat))
        // 系统信息
        .route("/system/is-elevated", get(handle_is_elevated))
        .route(
            "/system/restart-as-admin",
            axum::routing::post(handle_restart_as_admin),
        )
        // 本地文件代理（浏览器通过此端点访问 exe 目录下的资源文件）
        .route("/local-file", get(handle_serve_local_file))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            enforce_api_origin,
        ))
        .with_state(state);

    // 主路由：API + 静态前端页面
    let mut app: Router = Router::new().nest("/api", api_routes);

    // dev 构建：反向代理到 Vite dev server，实现实时 HMR
    #[cfg(debug_assertions)]
    {
        log::info!(
            "Web server [dev]: proxying frontend to Vite dev server at {}",
            VITE_DEV_URL
        );
        app = app.fallback(serve_vite_proxy);
    }

    // release 构建：优先从基础目录（默认 exe 同目录，可被无头宿主 --base-dir 覆盖）的 dist/
    // 提供前端页面（方便热更新前端），否则使用编译时内嵌的前端资源
    #[cfg(not(debug_assertions))]
    {
        let external_dist = crate::commands::utils::get_exe_directory()
            .ok()
            .map(|dir| dir.join("dist"))
            .filter(|dir| dir.exists());

        if let Some(dist_dir) = external_dist {
            log::info!("Web server: serving static files from {:?}", dist_dir);
            app = app.fallback_service(
                tower_http::services::ServeDir::new(&dist_dir)
                    .append_index_html_on_directories(true)
                    .fallback(tower_http::services::ServeFile::new(
                        dist_dir.join("index.html"),
                    )),
            );
        } else {
            log::info!("Web server: serving embedded frontend assets");
            app = app.fallback(serve_embedded);
        }
    }

    // 仅允许 Tauri WebView、本机同端口（及 debug 模式 Vite 1420）和开启局域网访问时的私网同端口来源。
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(move |origin, parts| {
            is_allowed_origin_value(origin, &parts.headers, actual_port, allow_lan_access)
        }))
        .allow_methods([Method::GET, Method::POST, Method::PUT, Method::DELETE])
        .allow_headers([
            header::CONTENT_TYPE,
            header::ACCEPT,
            header::AUTHORIZATION,
        ]);

    let app = app.layer(cors);

    // 在 _running_guard 之前完成并释放 listener，确保 shutdown_web_server() 返回时
    // 监听套接字已在内核关闭，新启动的进程能直接复用原端口。
    tokio::select! {
        res = axum::serve(listener, app) => {
            if let Err(e) = res {
                log::error!("Web server error: {}", e);
            }
        }
        _ = &mut shutdown_rx => {
            log::info!("Web server shutting down on port {}", actual_port);
        }
    }
}

// ============================================================================
// WebSocket 处理
// ============================================================================

/// GET /api/ws
/// WebSocket 升级入口；每个客户端连接后各自获得一个 broadcast Receiver
async fn handle_ws_upgrade(
    ws: WebSocketUpgrade,
    State(state): State<WebState>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Some(origin) = headers.get(header::ORIGIN) {
        if !is_allowed_origin_value(origin, &headers, state.actual_port, state.allow_lan_access) {
            return StatusCode::FORBIDDEN.into_response();
        }
    }

    ws.on_upgrade(move |socket| handle_ws_connection(socket, state))
        .into_response()
}

/// 每个 WebSocket 连接的处理循环
///
/// - 将 broadcast channel 中的事件序列化为 JSON 文本帧后发送
/// - 每 30 秒发送一次 Ping 保活
/// - 客户端断开或发送 Close 帧后退出
async fn handle_ws_connection(mut socket: WebSocket, state: WebState) {
    let mut rx = state.events.subscribe();
    let mut ping_interval = tokio::time::interval(std::time::Duration::from_secs(30));
    // 跳过第一次立即触发
    ping_interval.tick().await;

    loop {
        tokio::select! {
            // 从事件总线收到事件后筛选并转发给 WebSocket 客户端
            result = rx.recv() => {
                match result {
                    Ok(event) => {
                        if let Some(ws_event) = event.to_ws_event() {
                            match serde_json::to_string(&ws_event) {
                                Ok(json) => {
                                    if socket.send(Message::Text(json)).await.is_err() {
                                        break; // 客户端已断开
                                    }
                                }
                                Err(e) => {
                                    log::warn!("WS: failed to serialize event: {}", e);
                                }
                            }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                        // 消费过慢，跳过了 n 条消息
                        log::warn!("WS client lagged, skipped {} events", n);
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        break; // 广播器已关闭（应用退出）
                    }
                }
            }
            // 发送心跳 Ping
            _ = ping_interval.tick() => {
                if socket.send(Message::Ping(vec![])).await.is_err() {
                    break;
                }
            }
            // 接收客户端消息（主要用于检测断开）
            msg = socket.recv() => {
                match msg {
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(Message::Pong(_))) => {} // 忽略 Pong
                    Some(Ok(_)) => {}                // 忽略其他客户端消息
                    Some(Err(_)) => break,
                }
            }
        }
    }
}

// ============================================================================
// API Handlers
// ============================================================================

/// GET /api/interface
/// 返回已处理的 interface.json 内容、翻译文件及路径信息
async fn handle_get_interface(State(state): State<WebState>) -> impl IntoResponse {
    let pi = match state.app_config.interface_snapshot() {
        Ok(interface) => interface,
        Err(_) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": "读取 interface 状态失败" })),
            )
                .into_response();
        }
    };
    let translations = match state.app_config.translations_snapshot() {
        Ok(translations) => translations,
        Err(error) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": error })),
            )
                .into_response();
        }
    };
    let base_path = match state.app_config.base_path() {
        Ok(path) => path,
        Err(error) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": error })),
            )
                .into_response();
        }
    };
    let data_path = match state.app_config.data_path() {
        Ok(path) => path,
        Err(error) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": error })),
            )
                .into_response();
        }
    };

    match pi {
        Some(interface) => Json(serde_json::json!({
            "interface": interface,
            "translations": translations,
            "basePath": base_path,
            "dataPath": data_path,
            "webServerPort": get_actual_port(),
            "backendOS": std::env::consts::OS,
            "backendArch": std::env::consts::ARCH,
        }))
        .into_response(),
        None => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({ "error": "interface.json 尚未加载" })),
        )
            .into_response(),
    }
}

/// GET /api/config
/// 通知设置只在桌面端读写。
async fn handle_get_config(State(state): State<WebState>) -> impl IntoResponse {
    let mut config = match state.app_config.config_snapshot() {
        Ok(config) => config,
        Err(error) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": error })),
            )
                .into_response();
        }
    };
    if let Some(settings) = config
        .get_mut("settings")
        .and_then(serde_json::Value::as_object_mut)
    {
        settings.remove("externalNotification");
        settings.remove("runResultWebhook");
    }
    Json(config).into_response()
}

fn strip_webui_hidden_locks(status: &mut crate::commands::config_secrets::SecretLockStatus) {
    status.locked_secrets.retain(|entry| {
        !matches!(
            entry.scope,
            crate::commands::config_secrets::LockedSecretScope::ExternalNotification { .. }
        )
    });
}

/// GET /api/config/secret-status
/// 返回当前配置中被其他账户加密锁定的敏感项清单（绝不返回明文或密文）
async fn handle_get_config_secret_status(State(state): State<WebState>) -> impl IntoResponse {
    match state.app_config.secret_lock_status() {
        Ok(mut status) => {
            strip_webui_hidden_locks(&mut status);
            Json(status).into_response()
        }
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": error })),
        )
            .into_response(),
    }
}

/// PUT/POST /api/config
/// 更新配置：写入内存 + 持久化到磁盘 + 广播 ConfigChanged 给所有 WS 客户端
async fn handle_put_config(
    State(state): State<WebState>,
    Json(new_config): Json<serde_json::Value>,
) -> impl IntoResponse {
    if !new_config["settings"].is_object() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    match state.app_config.save_web_config(new_config) {
        Ok(mut lock_status) => {
            strip_webui_hidden_locks(&mut lock_status);
            // 通知所有客户端（WS 浏览器 + 桌面端宿主）配置已变更
            emit_config_changed(&state.events);
            (
                StatusCode::OK,
                Json(serde_json::json!({
                    "ok": true,
                    "lockedSecrets": lock_status.locked_secrets,
                    "storeError": lock_status.store_error,
                })),
            )
                .into_response()
        }
        Err(e) => {
            let status = match e.error_kind() {
                Some(
                    crate::commands::config_secrets::SecretErrorKind::MixedKeyRejected
                    | crate::commands::config_secrets::SecretErrorKind::LockedDeleteForbidden
                    | crate::commands::config_secrets::SecretErrorKind::StaleDegradedView,
                ) => StatusCode::CONFLICT,
                _ => StatusCode::INTERNAL_SERVER_ERROR,
            };
            let mut body = serde_json::json!({ "error": e.message() });
            if let Some(kind) = e.error_kind() {
                body["errorKind"] = serde_json::json!(kind);
            }
            (status, Json(body)).into_response()
        }
    }
}

/// GET /api/maa/state
/// 返回所有 Maa 实例状态快照（与 maa_get_all_states invoke 命令返回格式相同）
async fn handle_get_maa_state(State(state): State<WebState>) -> impl IntoResponse {
    match crate::commands::state::get_all_states_impl(&state.maa_state) {
        Ok(states) => Json(states).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// GET /api/maa/initialized
/// 返回 Maa 库初始化状态及版本号
async fn handle_get_maa_initialized(State(state): State<WebState>) -> impl IntoResponse {
    let version = match crate::commands::maa_library::initialized_version(&state.maa_state) {
        Ok(version) => version,
        Err(error) => {
            log::error!(
                "Failed to read MaaFramework initialization state: {}",
                error
            );
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": "读取 Maa 初始化状态失败" })),
            )
                .into_response();
        }
    };
    let initialized = version.is_some();

    Json(serde_json::json!({
        "initialized": initialized,
        "version": version,
    }))
    .into_response()
}

// ============================================================================
// Phase 2: Maa 操作端点
// ============================================================================

/// GET /api/maa/devices
/// 扫描并返回 ADB 设备列表（会更新 MaaState 缓存）
async fn handle_get_adb_devices(State(state): State<WebState>) -> impl IntoResponse {
    match find_adb_devices_impl(state.maa_state).await {
        Ok(devices) => Json(serde_json::to_value(&devices).unwrap_or_default()).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// GET /api/maa/windows
/// 扫描并返回 Win32 窗口列表（可选 class_regex / window_regex 过滤参数）
async fn handle_get_win32_windows(
    State(state): State<WebState>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> impl IntoResponse {
    let class_regex = params.get("class_regex").cloned();
    let window_regex = params.get("window_regex").cloned();

    if params.get("diagnostics").is_some_and(|value| value == "true") {
        return match diagnose_win32_windows_impl(state.maa_state, class_regex, window_regex).await {
            Ok(reason) => Json(serde_json::json!(reason)).into_response(),
            Err(e) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response(),
        };
    }
    match find_win32_windows_impl(state.maa_state, class_regex, window_regex).await {
        Ok(windows) => Json(serde_json::to_value(&windows).unwrap_or_default()).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// GET /api/maa/wlroots-sockets
/// 扫描并返回 WlRoots socket 列表（会更新 MaaState 缓存）
async fn handle_get_wlroots_sockets(State(state): State<WebState>) -> impl IntoResponse {
    match find_wlroots_sockets_impl(state.maa_state).await {
        Ok(sockets) => Json(serde_json::to_value(&sockets).unwrap_or_default()).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// GET /api/maa/gamescope-instances
/// 扫描并返回 gamescope 实例列表（会更新 MaaState 缓存）
async fn handle_get_gamescope_instances(State(state): State<WebState>) -> impl IntoResponse {
    match find_gamescope_instances_impl(state.maa_state).await {
        Ok(instances) => Json(serde_json::to_value(&instances).unwrap_or_default()).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// PUT /api/maa/instances/:id
/// 创建实例（幂等）
async fn handle_create_instance(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
) -> impl IntoResponse {
    ensure_instance_exists(&state.maa_state, &instance_id);
    Json(serde_json::json!({ "ok": true })).into_response()
}

/// DELETE /api/maa/instances/:id
/// 销毁实例
async fn handle_destroy_instance(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
) -> impl IntoResponse {
    match destroy_instance_impl(&state.maa_state, &instance_id) {
        Ok(()) => {
            emit_state_changed(&state.events, &instance_id, "destroyed");
            Json(serde_json::json!({ "ok": true })).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// POST /api/maa/instances/:id/disconnect
/// 只断开游戏窗口，保留实例、资源、日志和任务结果，与 Tauri invoke `maa_release_controller` 使用同一套实现
async fn handle_release_controller(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
) -> impl IntoResponse {
    match release_controller_impl(&state.maa_state, &instance_id) {
        Ok(outcome) => {
            if outcome == ReleaseControllerOutcome::Released {
                emit_state_changed(&state.events, &instance_id, "disconnected");
            }
            Json(serde_json::json!({ "outcome": outcome })).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// POST /api/maa/instances/:id/window-hold
/// 开始任务期间占用游戏窗口，避免桌面端空闲断开；返回占用 ID
async fn handle_acquire_window_hold(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
) -> impl IntoResponse {
    match acquire_window_hold(&state.maa_state, &instance_id) {
        Ok(hold_id) => Json(serde_json::json!({ "holdId": hold_id })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// DELETE /api/maa/instances/:id/window-hold/:hold_id
/// 释放开始任务期间的窗口占用
async fn handle_release_window_hold(
    State(state): State<WebState>,
    axum::extract::Path((_instance_id, hold_id)): axum::extract::Path<(String, u64)>,
) -> impl IntoResponse {
    match release_window_hold(&state.maa_state, hold_id) {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// 确保指定实例存在，不存在则自动创建
fn ensure_instance_exists(maa_state: &Arc<MaaState>, instance_id: &str) {
    if let Ok(mut instances) = maa_state.instances.lock() {
        instances
            .entry(instance_id.to_string())
            .or_insert_with(crate::commands::types::InstanceRuntime::default);
    }
}

/// POST /api/maa/instances/:id/connect
/// 连接控制器；自动创建不存在的实例
async fn handle_connect_controller(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
    Json(config): Json<ControllerConfig>,
) -> impl IntoResponse {
    let project_interface = match state.app_config.interface_snapshot() {
        Ok(pi) => pi,
        Err(error) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": error })),
            )
                .into_response();
        }
    };
    if !is_controller_allowed_by_interface(&config, project_interface.as_ref()) {
        log::warn!(
            "Web server rejected undeclared controller type on instance {}",
            instance_id
        );
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "当前配置未声明该类型的控制器，拒绝连接" })),
        )
            .into_response();
    }

    ensure_instance_exists(&state.maa_state, &instance_id);

    let events = state.events.clone();
    let on_event = Arc::new(move |msg: &str, detail: &str| {
        emit_callback_event(&events, msg, detail);
    });

    match connect_controller_impl(state.maa_state, instance_id.clone(), config, on_event).await {
        Ok(conn_id) => {
            emit_state_changed(&state.events, &instance_id, "connected");
            Json(serde_json::json!({ "connId": conn_id })).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// POST /api/maa/instances/:id/resource/load
/// 加载资源（异步，通过 WebSocket 回调通知完成状态）
/// Body: `{ "paths": ["/path/to/resource"] }`
async fn handle_load_resource(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
    Json(body): Json<serde_json::Value>,
) -> impl IntoResponse {
    ensure_instance_exists(&state.maa_state, &instance_id);

    let paths: Vec<String> = match body.get("paths").and_then(|v| v.as_array()) {
        Some(arr) => arr
            .iter()
            .filter_map(|v| v.as_str().map(String::from))
            .collect(),
        None => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "missing 'paths' array" })),
            )
                .into_response();
        }
    };

    let base_path = match state.app_config.base_path() {
        Ok(base_path) => base_path,
        Err(error) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": error })),
            )
                .into_response();
        }
    };
    if paths.iter().any(|p| !is_path_within_base(p, &base_path)) {
        log::warn!(
            "Web server rejected resource path outside base_path for instance {}",
            instance_id
        );
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "非法资源路径，拒绝加载" })),
        )
            .into_response();
    }

    let events = state.events.clone();
    let on_event = Arc::new(move |msg: &str, detail: &str| {
        emit_callback_event(&events, msg, detail);
    });

    match load_resource_impl(
        &state.maa_state,
        &instance_id,
        &paths,
        on_event,
        Some(&state.events),
    ) {
        Ok(res_ids) => {
            emit_state_changed(&state.events, &instance_id, "resource-loading");
            Json(serde_json::json!({ "resIds": res_ids })).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// POST /api/maa/instances/:id/tasks/run
/// 运行一批任务（不启动 agent，适用于已连接的实例）
/// Body: `[{"entry": "TaskName", "pipelineOverride": "{}", "selected_task_id": "..." }]`
fn open_web_tasks_error_response(
    err: crate::commands::config_secrets::SecretError,
) -> axum::response::Response {
    let (status, message) = match err.kind {
        crate::commands::config_secrets::SecretErrorKind::StoreUnavailable => (
            StatusCode::LOCKED,
            "系统凭据库当前不可用，无法解密任务中的敏感配置，请先解锁系统凭据库后重试",
        ),
        crate::commands::config_secrets::SecretErrorKind::WebUiPasswordUnsupported => (
            StatusCode::CONFLICT,
            "WebUI 暂不支持运行包含密码选项的任务，请在桌面端启动",
        ),
        kind if kind.is_key_or_store_issue() => (
            StatusCode::LOCKED,
            "任务包含由其他系统账户加密的敏感配置，当前账户无法解密运行，请在原账户运行或先在桌面端重置已锁定的加密配置",
        ),
        _ => (StatusCode::CONFLICT, "无法验证任务配置，请刷新后重试"),
    };
    (
        status,
        Json(serde_json::json!({ "error": message, "errorKind": err.kind })),
    )
        .into_response()
}

async fn handle_run_task(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
    Json(mut tasks): Json<Vec<TaskConfig>>,
) -> impl IntoResponse {
    let saved_config = match state.app_config.config_snapshot() {
        Ok(config) => config,
        Err(_) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": "读取配置状态失败" })),
            )
                .into_response();
        }
    };
    if let Err(err) = crate::commands::config_secrets::open_web_tasks(
        &state.app_config.project_name(),
        &saved_config,
        &instance_id,
        &mut tasks,
    ) {
        return open_web_tasks_error_response(err);
    }
    let mut task_ids = Vec::new();
    let maa = state.maa_state;

    for task in &tasks {
        match run_task_impl(
            &state.events,
            &maa,
            &instance_id,
            &task.entry,
            &task.pipeline_override,
            task.selected_task_id.as_deref(),
        ) {
            Ok(id) => task_ids.push(id),
            Err(e) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(serde_json::json!({ "error": e })),
                )
                    .into_response();
            }
        }
    }

    emit_state_changed(&state.events, &instance_id, "task-started");

    Json(serde_json::json!({ "taskIds": task_ids })).into_response()
}

/// POST /api/maa/instances/:id/tasks/start 请求体
#[derive(serde::Deserialize)]
struct StartTasksRequest {
    tasks: Vec<TaskConfig>,
    #[serde(default)]
    agent_configs: Option<Vec<AgentConfig>>,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    tcp_compat_mode: Option<bool>,
    #[serde(default)]
    pi_envs: Option<std::collections::HashMap<String, String>>,
    #[serde(default)]
    reset_state: Option<bool>,
    #[serde(default)]
    keep_awake: Option<String>,
    /// 当前 controller 描述，仅用于遥测埋点
    #[serde(default)]
    controller_info: Option<ControllerInfo>,
}

/// POST /api/maa/instances/:id/tasks/start
/// 启动任务（支持 Agent），与 Tauri invoke `maa_start_tasks` 使用同一套实现
async fn handle_start_tasks(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
    Json(mut body): Json<StartTasksRequest>,
) -> impl IntoResponse {
    let saved_config = match state.app_config.config_snapshot() {
        Ok(config) => config,
        Err(_) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": "读取配置状态失败" })),
            )
                .into_response();
        }
    };
    if let Err(err) = crate::commands::config_secrets::open_web_tasks(
        &state.app_config.project_name(),
        &saved_config,
        &instance_id,
        &mut body.tasks,
    ) {
        return open_web_tasks_error_response(err);
    }
    let base_path = match state.app_config.base_path() {
        Ok(path) => path,
        Err(error) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": error })),
            )
                .into_response();
        }
    };
    let project_interface = match state.app_config.interface_snapshot() {
        Ok(interface) => interface,
        Err(error) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": error })),
            )
                .into_response();
        }
    };

    if let Some(requested_cwd) = body.cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if requested_cwd != "." && !is_path_within_base(requested_cwd, &base_path) {
            log::warn!(
                "Web server rejected out-of-bounds cwd on tasks/start for instance {}",
                instance_id
            );
            return (
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({ "error": "拒绝使用基础目录之外的工作目录" })),
            )
                .into_response();
        }
    }

    let trusted_agent_configs =
        match resolve_http_agent_configs(body.agent_configs, project_interface.as_ref()) {
            Ok(cfgs) => cfgs,
            Err(msg) => {
                log::warn!(
                    "Web server rejected untrusted agent_configs on instance {}: {}",
                    instance_id,
                    msg
                );
                return (
                    StatusCode::FORBIDDEN,
                    Json(serde_json::json!({ "error": msg })),
                )
                    .into_response();
            }
        };

    ensure_instance_exists(&state.maa_state, &instance_id);

    match start_tasks_impl(
        state.events.clone(),
        &state.maa_state,
        TaskStart {
            instance_id,
            tasks: body.tasks,
            agent_configs: trusted_agent_configs,
            cwd: base_path,
            tcp_compat_mode: body.tcp_compat_mode.unwrap_or(false),
            pi_envs: body.pi_envs,
            reset_state: body.reset_state.unwrap_or(true),
            keep_awake: body.keep_awake,
            controller_info: body.controller_info,
        },
    )
    .await
    {
        Ok(task_ids) => Json(serde_json::json!({ "taskIds": task_ids })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

#[derive(serde::Deserialize)]
struct StopQuery {
    stop_token: Option<String>,
}

/// POST /api/maa/instances/:id/tasks/stop
/// 停止当前实例的任务
async fn handle_stop_task(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
    Query(query): Query<StopQuery>,
) -> impl IntoResponse {
    match stop_task_impl(&state.maa_state, &instance_id, query.stop_token.as_deref()) {
        Ok(Some(token)) => {
            emit_state_changed(&state.events, &instance_id, "task-stopped");
            Json(serde_json::json!({ "ok": true, "stopToken": token })).into_response()
        }
        Ok(None) => Json(serde_json::json!({ "ok": false })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// POST /api/maa/instances/:id/tasks/:task_id/pipeline 请求体
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct OverridePipelineRequest {
    pipeline_override: String,
}

/// POST /api/maa/instances/:id/tasks/:task_id/pipeline
/// 覆盖已提交任务的 Pipeline 配置，与 Tauri invoke `maa_override_pipeline` 使用同一套实现
async fn handle_override_pipeline(
    State(state): State<WebState>,
    axum::extract::Path((instance_id, task_id)): axum::extract::Path<(String, i64)>,
    Json(body): Json<OverridePipelineRequest>,
) -> impl IntoResponse {
    if let Err(msg) =
        crate::commands::config_secrets::reject_sealed_payload(&body.pipeline_override)
    {
        return (
            StatusCode::LOCKED,
            Json(serde_json::json!({
                "error": msg,
                "errorKind": crate::commands::config_secrets::SecretErrorKind::DecryptFailed,
            })),
        )
            .into_response();
    }
    match override_pipeline_impl(
        &state.maa_state,
        &instance_id,
        task_id,
        &body.pipeline_override,
    ) {
        Ok(success) => Json(serde_json::json!({ "success": success })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// POST /api/maa/instances/:id/agent/stop
/// 停止 Agent 并断开连接，与 Tauri invoke `maa_stop_agent` 使用同一套实现
async fn handle_stop_agent(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
    Query(query): Query<StopQuery>,
) -> impl IntoResponse {
    match stop_agent_if_current(&state.maa_state, &instance_id, query.stop_token.as_deref()) {
        Ok(ok) => Json(serde_json::json!({ "ok": ok })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// POST /api/maa/instances/:id/click
///
/// Body: `{ "x": 100, "y": 200 }`
#[derive(serde::Deserialize)]
struct PostClickRequest {
    x: i32,
    y: i32,
}

async fn handle_post_click(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
    body: Result<Json<PostClickRequest>, axum::extract::rejection::JsonRejection>,
) -> impl IntoResponse {
    let body = match body {
        Ok(Json(b)) => b,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": err.body_text() })),
            )
                .into_response();
        }
    };

    match post_click_impl(&state.maa_state, &instance_id, body.x, body.y) {
        Ok(id) => (StatusCode::OK, Json(serde_json::json!({ "clickId": id }))).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// GET /api/maa/instances/:id/screenshot
///
/// 返回该实例的最新缓存截图（PNG 二进制）。
///
/// 若后端截图循环已运行（订阅者存在），缓存通常立即可用。
/// 若缓存为空（从未截图），则回退到一次性触发 post_screencap 并等待（最多 10 秒），
/// 保持对未订阅场景的兼容性。
async fn handle_get_screenshot(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
) -> impl IntoResponse {
    // 优先返回缓存，无缓存时触发一次兜底截图并等待（最多 10 秒）
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut fallback_triggered = false;

    loop {
        match get_cached_image_impl(&state.maa_state, &instance_id) {
            Ok(data_url) if !data_url.is_empty() => {
                if let Some(b64) = data_url.strip_prefix("data:image/png;base64,") {
                    use base64::{engine::general_purpose::STANDARD, Engine as _};
                    if let Ok(bytes) = STANDARD.decode(b64) {
                        return (StatusCode::OK, [(header::CONTENT_TYPE, "image/png")], bytes)
                            .into_response();
                    }
                }
                return Json(serde_json::json!({ "dataUrl": data_url })).into_response();
            }
            _ => {}
        }

        if std::time::Instant::now() > deadline {
            return (
                StatusCode::GATEWAY_TIMEOUT,
                Json(serde_json::json!({ "error": "截图超时" })),
            )
                .into_response();
        }

        // 缓存为空时兜底触发一次截图（兼容无订阅者场景）
        if !fallback_triggered {
            fallback_triggered = true;
            let _ = post_screencap_impl(&state.maa_state, &instance_id);
        }

        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
}

/// POST /api/maa/instances/:id/screenshot/subscribe
/// Body: `{ "subscriber_id": "...", "interval_ms": 200 }`
///
/// 注册截图订阅者。后端统一截图循环将按所有订阅者中最快的间隔驱动截图，
/// 确保同一实例的 post_screencap 全局只有一份在运行。
async fn handle_screenshot_subscribe(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
    Json(body): Json<serde_json::Value>,
) -> impl IntoResponse {
    let subscriber_id = match body.get("subscriber_id").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "missing subscriber_id" })),
            )
                .into_response();
        }
    };
    let interval_ms = body
        .get("interval_ms")
        .and_then(|v| v.as_u64())
        .unwrap_or(1000);

    let handle = tokio::runtime::Handle::current();
    state.maa_state.screenshot_service.subscribe(
        state.maa_state.clone(),
        instance_id,
        subscriber_id,
        interval_ms,
        handle,
    );
    Json(serde_json::json!({ "ok": true })).into_response()
}

/// POST /api/maa/instances/:id/screenshot/unsubscribe
/// Body: `{ "subscriber_id": "..." }`
///
/// 取消截图订阅。若该实例无剩余订阅者，截图循环将自动停止。
async fn handle_screenshot_unsubscribe(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
    Json(body): Json<serde_json::Value>,
) -> impl IntoResponse {
    let subscriber_id = match body.get("subscriber_id").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "missing subscriber_id" })),
            )
                .into_response();
        }
    };
    state
        .maa_state
        .screenshot_service
        .unsubscribe(&instance_id, &subscriber_id);
    Json(serde_json::json!({ "ok": true })).into_response()
}

/// GET /api/background-image
/// 读取配置中的背景图路径并返回图片二进制数据
async fn handle_get_background_image(State(state): State<WebState>) -> impl IntoResponse {
    let config = match state.app_config.config_snapshot() {
        Ok(config) => config,
        Err(error) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": error })),
            )
                .into_response();
        }
    };

    let image_path = config
        .get("settings")
        .and_then(|s| s.get("backgroundImage"))
        .and_then(|p| p.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    match image_path {
        Some(path) => {
            let ext = std::path::Path::new(&path)
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("");
            if !is_allowed_background_image_ext(ext) {
                return (StatusCode::FORBIDDEN, "不支持的背景图文件类型").into_response();
            }
            match std::fs::read(&path) {
                Ok(data) => {
                    let content_type = mime_from_extension(&ext.to_ascii_lowercase());
                    (StatusCode::OK, [(header::CONTENT_TYPE, content_type)], data).into_response()
                }
                Err(e) => {
                    (StatusCode::NOT_FOUND, format!("背景图读取失败: {}", e)).into_response()
                }
            }
        }
        None => (StatusCode::NOT_FOUND, "未设置背景图片").into_response(),
    }
}

/// GET /api/local-file?path=relative/path
/// 代理 exe 目录下的本地资源文件（图标、描述、翻译等），供浏览器客户端使用。
/// 包含路径穿越保护，仅允许访问 exe 目录内的文件。
async fn handle_serve_local_file(
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> impl IntoResponse {
    use crate::commands::file_ops::resolve_local_file_path;

    let file_path = match params.get("path") {
        Some(p) if !p.is_empty() => p.as_str(),
        _ => return (StatusCode::BAD_REQUEST, "缺少 path 参数").into_response(),
    };

    let resolved = match resolve_local_file_path(file_path) {
        Ok(p) => p,
        Err(e) => return (StatusCode::BAD_REQUEST, e).into_response(),
    };

    match std::fs::read(&resolved) {
        Ok(data) => {
            let ext = resolved.extension().and_then(|e| e.to_str()).unwrap_or("");
            let content_type = mime_from_extension(ext);
            (StatusCode::OK, [(header::CONTENT_TYPE, content_type)], data).into_response()
        }
        Err(_) => (StatusCode::NOT_FOUND, "文件不存在").into_response(),
    }
}

/// GET /api/logs — 获取所有实例的运行日志
async fn handle_get_all_logs(State(state): State<WebState>) -> impl IntoResponse {
    match state.maa_state.log_buffer.lock() {
        Ok(buffer) => Json(buffer.get_all().clone()).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

/// POST /api/logs/:id — 推送一条运行日志
async fn handle_push_log(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
    Json(entry): Json<crate::commands::types::LogEntryDto>,
) -> impl IntoResponse {
    match state.maa_state.log_buffer.lock() {
        Ok(mut buffer) => {
            buffer.push(&instance_id, entry);
            StatusCode::NO_CONTENT.into_response()
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

/// DELETE /api/logs/:id — 清空指定实例的运行日志
async fn handle_clear_instance_logs(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
) -> impl IntoResponse {
    match state.maa_state.log_buffer.lock() {
        Ok(mut buffer) => {
            buffer.clear_instance(&instance_id);
            StatusCode::NO_CONTENT.into_response()
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

/// GET /api/heartbeat
/// 轻量心跳端点，供 Web 客户端检测后端是否存活
async fn handle_heartbeat() -> impl IntoResponse {
    Json(serde_json::json!({ "ok": true })).into_response()
}

/// GET /api/system/is-elevated
/// 返回当前进程是否以管理员权限运行
async fn handle_is_elevated() -> impl IntoResponse {
    Json(serde_json::json!({
        "elevated": crate::commands::system::is_elevated(),
    }))
    .into_response()
}

/// POST /api/system/restart-as-admin
/// 以管理员权限重启应用
async fn handle_restart_as_admin(State(state): State<WebState>) -> impl IntoResponse {
    let Some(cb) = &state.on_restart_as_admin else {
        return (
            StatusCode::NOT_IMPLEMENTED,
            Json(serde_json::json!({ "error": "当前运行模式不支持以管理员身份重启" })),
        )
            .into_response();
    };
    match cb() {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

async fn handle_get_account_state() -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    crate::commands::account_state::get_account_state_impl()
        .await
        .map(Json)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))
}

#[derive(serde::Deserialize)]
struct RedeemCodesQuery {
    #[serde(rename = "accountKey")]
    account_key: Option<String>,
    #[serde(rename = "forceRefresh")]
    force_refresh: Option<bool>,
}

#[derive(serde::Deserialize)]
struct RedeemCodeStatusPayload {
    #[serde(rename = "accountKey")]
    account_key: Option<String>,
    code: String,
    redeemed: bool,
}

async fn handle_get_redeem_codes_state(
    Query(query): Query<RedeemCodesQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    crate::commands::redeem_codes::get_redeem_codes_state_impl(
        query.account_key,
        query.force_refresh,
    )
    .await
    .map(Json)
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))
}

async fn handle_set_redeem_code_status(
    State(state): State<WebState>,
    Json(payload): Json<RedeemCodeStatusPayload>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    crate::commands::redeem_codes::set_redeem_code_status_impl(
        &state.events,
        payload.account_key,
        payload.code,
        payload.redeemed,
    )
    .await
    .map(Json)
    .map_err(|e| (StatusCode::BAD_REQUEST, e))
}

#[derive(serde::Deserialize)]
struct FishingStatsQuery {
    #[serde(rename = "accountKey")]
    account_key: Option<String>,
}

async fn handle_get_fishing_stats(
    Query(query): Query<FishingStatsQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    crate::commands::fishing_stats::get_fishing_stats_impl(query.account_key)
        .await
        .map(Json)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))
}

async fn handle_clear_fishing_stats(
    State(state): State<WebState>,
    Query(query): Query<FishingStatsQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    crate::commands::fishing_stats::clear_fishing_stats_impl(&state.events, query.account_key)
        .await
        .map(Json)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))
}

#[derive(serde::Deserialize)]
struct HarvestStatsQuery {
    #[serde(rename = "accountKey")]
    account_key: Option<String>,
    kind: Option<String>,
}

async fn handle_get_harvest_stats(
    Query(query): Query<HarvestStatsQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    crate::commands::harvest_stats::get_harvest_stats_impl(query.account_key)
        .await
        .map(Json)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))
}

async fn handle_clear_harvest_stats(
    State(state): State<WebState>,
    Query(query): Query<HarvestStatsQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    crate::commands::harvest_stats::clear_harvest_stats_impl(
        &state.events,
        query.account_key,
        query.kind,
    )
    .await
    .map(Json)
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))
}

fn aggregator_http_error(error: AggregatorError) -> axum::response::Response {
    (
        StatusCode::from_u16(error.status).unwrap_or(StatusCode::BAD_GATEWAY),
        Json(serde_json::json!({"error":error})),
    )
        .into_response()
}
async fn handle_aggregator_fetch(
    State(state): State<WebState>,
    payload: Result<Json<AggregatorFetchRequest>, axum::extract::rejection::JsonRejection>,
) -> axum::response::Response {
    let request = match payload {Ok(Json(r))=>r,Err(_)=>return (StatusCode::BAD_REQUEST,Json(serde_json::json!({"error":{"code":"INVALID_REQUEST","message":"Invalid aggregator request","retryAfterMs":0}}))).into_response()};
    match state.aggregator.fetch(request).await {
        Ok(r) => Json(r).into_response(),
        Err(e) => aggregator_http_error(e),
    }
}
async fn handle_aggregator_status(State(state): State<WebState>) -> impl IntoResponse {
    Json(state.aggregator.status().await)
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct AggregatorIconQuery { name: String }
async fn handle_aggregator_icon(State(state): State<WebState>, Query(query): Query<AggregatorIconQuery>) -> axum::response::Response {
    match state.aggregator.get_icon(&query.name).await {
        Ok(icon) => ([(header::CONTENT_TYPE, icon.mime_type), (header::CACHE_CONTROL, "public, max-age=31536000, immutable"), (header::X_CONTENT_TYPE_OPTIONS, "nosniff")], icon.bytes.clone()).into_response(),
        Err(error) => aggregator_http_error(error),
    }
}
async fn handle_aggregator_mutate(
    State(state):State<WebState>,headers:HeaderMap,payload:Result<Json<AggregatorMutateRequest>,axum::extract::rejection::JsonRejection>
)->axum::response::Response {
    if !aggregator_mutation_origin_allowed(&headers) {
        return (StatusCode::FORBIDDEN,Json(serde_json::json!({"error":{"code":"INVALID_ORIGIN","message":"Cross-origin mutation rejected","retryAfterMs":0}}))).into_response();
    }
    let request=match payload {Ok(Json(r))=>r,Err(_)=>return (StatusCode::BAD_REQUEST,Json(serde_json::json!({"error":{"code":"INVALID_REQUEST","message":"Invalid mutation request","retryAfterMs":0}}))).into_response()};
    match state.aggregator.mutate(request).await {Ok(r)=>Json(r).into_response(),Err(e)=>aggregator_http_error(e)}
}
fn aggregator_mutation_origin_allowed(headers:&HeaderMap)->bool {
    let Some(origin)=headers.get(header::ORIGIN).and_then(|v|v.to_str().ok()) else{return true;};
    let Some(host)=headers.get(header::HOST).and_then(|v|v.to_str().ok()) else{return false;};
    let Ok(uri)=origin.parse::<axum::http::Uri>() else{return false;};
    if !matches!(uri.scheme_str(),Some("http"|"https")) {return false;}
    if uri.authority().is_some_and(|a|a.as_str().eq_ignore_ascii_case(host)) {return true;}
    #[cfg(debug_assertions)]
    if uri.scheme_str()==Some("http") && uri.port_u16()==Some(1420) {
        return host.parse::<axum::http::uri::Authority>().ok().is_some_and(|backend|uri.host().is_some_and(|h|h.eq_ignore_ascii_case(backend.host())));
    }
    false
}

#[cfg(test)]
mod aggregator_route_tests {
    use super::*;
    #[test]
    fn new_mutation_route_rejects_unrelated_browser_origins() {
        let mut headers=HeaderMap::new();headers.insert(header::HOST,"localhost:12701".parse().unwrap());
        assert!(aggregator_mutation_origin_allowed(&headers));
        for origin in ["https://evil.example","null","file://","http://localhost.evil:12701"] {
            headers.insert(header::ORIGIN,origin.parse().unwrap());assert!(!aggregator_mutation_origin_allowed(&headers));
        }
        headers.insert(header::ORIGIN,"http://localhost:12701".parse().unwrap());assert!(aggregator_mutation_origin_allowed(&headers));
        #[cfg(debug_assertions)] {headers.insert(header::ORIGIN,"http://localhost:1420".parse().unwrap());assert!(aggregator_mutation_origin_allowed(&headers));}
    }
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct AggregatorClearRequest {
    endpoint: Option<String>,
}
async fn handle_aggregator_clear(
    State(state): State<WebState>,
    body: axum::body::Bytes,
) -> axum::response::Response {
    let endpoint = if body.is_empty() { None } else {
        match serde_json::from_slice::<AggregatorClearRequest>(&body) {
            Ok(request) => request.endpoint,
            Err(_) => return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error":{"code":"INVALID_REQUEST","message":"Invalid clear request","retryAfterMs":0}}))).into_response(),
        }
    };
    match state.aggregator.clear(endpoint).await {
        Ok(r) => Json(r).into_response(),
        Err(e) => aggregator_http_error(e),
    }
}

#[cfg(test)]
mod listener_lifecycle_tests {
    use super::*;

    #[test]
    fn lifecycle_shutdown_releases_listener_immediately() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("build tokio runtime");
        let lifecycle = Arc::new(ServerLifecycle::new());
        let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);

        let (bound_tx, bound_rx) = std::sync::mpsc::channel();
        let lifecycle_task = Arc::clone(&lifecycle);
        let handle = rt.spawn(async move {
            let (mut shutdown_rx, _guard) = lifecycle_task.register().expect("register server");
            let listener = bind_non_inheritable_listener(addr).expect("bind listener");
            let port = listener.local_addr().expect("local addr").port();
            bound_tx.send(port).expect("send port");

            let app = Router::new().route("/ping", get(|| async { "pong" }));
            tokio::select! {
                _ = axum::serve(listener, app) => {}
                _ = &mut shutdown_rx => {}
            }
        });

        let port = bound_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("receive bound port");
        // Shutdown must wait until the listener is dropped so the same port is immediately free.
        lifecycle.shutdown(Duration::from_secs(2));
        let rebound = rt.block_on(async {
            bind_non_inheritable_listener(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port))
        });
        assert!(
            rebound.is_ok(),
            "expected port {} to be reusable immediately after shutdown, got {:?}",
            port,
            rebound.err()
        );
        rt.block_on(handle).expect("join server task");
    }

    #[cfg(windows)]
    #[test]
    fn bound_listener_is_not_inherited_by_spawned_child_process() {
        use std::os::windows::io::AsRawSocket;
        use std::process::{Command, Stdio};
        use windows::Win32::Foundation::{GetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT};

        let rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("build tokio runtime");

        let (port, mut child) = rt.block_on(async {
            let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);
            let listener = bind_non_inheritable_listener(addr).expect("bind listener");
            let port = listener.local_addr().expect("local addr").port();

            let mut listener_flags: u32 = 0;
            unsafe {
                GetHandleInformation(
                    HANDLE(listener.as_raw_socket() as *mut std::ffi::c_void),
                    &mut listener_flags,
                )
                .expect("GetHandleInformation on listener");
            }
            assert_eq!(
                listener_flags & HANDLE_FLAG_INHERIT.0,
                0,
                "listening socket must not be inheritable"
            );

            // Also verify an accepted socket inherits non-inheritability.
            let client_fut = tokio::net::TcpStream::connect((Ipv4Addr::LOCALHOST, port));
            let accept_fut = listener.accept();
            let (client_res, accept_res) = tokio::join!(client_fut, accept_fut);
            let _client = client_res.expect("connect to listener");
            let (server_stream, _) = accept_res.expect("accept client");
            let mut accepted_flags: u32 = 0;
            unsafe {
                GetHandleInformation(
                    HANDLE(server_stream.as_raw_socket() as *mut std::ffi::c_void),
                    &mut accepted_flags,
                )
                .expect("GetHandleInformation on accepted socket");
            }
            assert_eq!(
                accepted_flags & HANDLE_FLAG_INHERIT.0,
                0,
                "accepted socket must not be inheritable"
            );
            drop(server_stream);
            drop(_client);

            // Spawn a child with piped stdio (forces bInheritHandles = TRUE on Windows)
            // while the listener is open, then drop the listener while the child is alive.
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let child = Command::new("cmd.exe")
                .args(["/c", "ping -n 6 127.0.0.1 >nul"])
                .creation_flags(CREATE_NO_WINDOW)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .expect("spawn child process");

            drop(listener);
            (port, child)
        });

        // While the child process is still running, the exact same port must be immediately
        // re-bindable. If the child had inherited the socket handle, this bind would fail
        // with AddrInUse.
        let rebind_result = rt.block_on(async {
            bind_non_inheritable_listener(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port))
        });

        let _ = child.kill();
        let _ = child.wait();

        assert!(
            rebind_result.is_ok(),
            "port {} stayed occupied while child process was alive: {:?}",
            port,
            rebind_result.err()
        );
    }
}

#[cfg(test)]
mod security_hardening_tests {
    use super::*;

    #[test]
    fn origin_allowlist_accepts_tauri_and_loopback_and_rejects_external() {
        for origin in [
            "tauri://localhost",
            "http://tauri.localhost",
            "https://tauri.localhost",
            "http://127.0.0.1:12701",
            "http://localhost:12701",
            "http://[::1]:12701",
        ] {
            assert!(
                is_allowed_origin(origin, Some("127.0.0.1:12701"), 12701, false),
                "expected allowed origin: {}",
                origin
            );
        }

        for origin in [
            "https://evil.example",
            "http://evil.example:12701",
            "http://localhost.evil:12701",
            "http://127.0.0.1:9999",
            "null",
            "file://",
            "javascript:alert(1)",
            "http://192.168.1.20:12701",
        ] {
            assert!(
                !is_allowed_origin(origin, Some("127.0.0.1:12701"), 12701, false),
                "expected rejected origin: {}",
                origin
            );
        }
    }

    #[test]
    fn origin_allowlist_lan_access_requires_opt_in_and_private_host() {
        assert!(!is_allowed_origin(
            "http://192.168.1.50:12701",
            Some("192.168.1.50:12701"),
            12701,
            false
        ));
        assert!(is_allowed_origin(
            "http://192.168.1.50:12701",
            Some("192.168.1.50:12701"),
            12701,
            true
        ));
        assert!(is_allowed_origin(
            "http://100.88.12.3:12701",
            Some("100.88.12.3:12701"),
            12701,
            true
        ));
        // Mismatched Host header or public IP / public domain must still be rejected
        assert!(!is_allowed_origin(
            "http://192.168.1.50:12701",
            Some("192.168.1.99:12701"),
            12701,
            true
        ));
        assert!(!is_allowed_origin(
            "http://8.8.8.8:12701",
            Some("8.8.8.8:12701"),
            12701,
            true
        ));
        assert!(!is_allowed_origin(
            "https://evil.example:12701",
            Some("evil.example:12701"),
            12701,
            true
        ));
    }

    #[test]
    fn api_origin_guard_blocks_cross_site_simple_post_without_origin() {
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, "127.0.0.1:12701".parse().unwrap());
        headers.insert("sec-fetch-site", "cross-site".parse().unwrap());

        assert!(!is_api_request_origin_allowed(
            &Method::POST,
            &headers,
            12701,
            false
        ));
        assert!(!is_api_request_origin_allowed(
            &Method::PUT,
            &headers,
            12701,
            false
        ));
        // Non-CORS <img> GET from Tauri WebView without Origin stays compatible
        assert!(is_api_request_origin_allowed(
            &Method::GET,
            &headers,
            12701,
            false
        ));

        // Disallowed Origin on GET is still rejected
        headers.insert(header::ORIGIN, "https://evil.example".parse().unwrap());
        assert!(!is_api_request_origin_allowed(
            &Method::GET,
            &headers,
            12701,
            false
        ));
    }

    #[test]
    fn http_agent_configs_rejects_arbitrary_exec_and_allows_interface_agent() {
        let pi = serde_json::json!({
            "agent": {
                "child_exec": "./python/python.exe",
                "child_args": ["-u", "-m", "maapetit.agent"]
            }
        });

        assert!(resolve_http_agent_configs(None, Some(&pi))
            .unwrap()
            .is_none());
        assert!(resolve_http_agent_configs(Some(vec![]), Some(&pi))
            .unwrap()
            .is_none());

        let legitimate = AgentConfig {
            child_exec: "./python/python.exe".to_string(),
            child_args: Some(vec!["-u".to_string(), "-m".to_string(), "maapetit.agent".to_string()]),
            identifier: None,
            timeout: None,
        };
        let resolved = resolve_http_agent_configs(Some(vec![legitimate]), Some(&pi))
            .expect("interface agent should be allowed")
            .expect("should return trusted agent");
        assert_eq!(resolved.len(), 1);
        assert_eq!(resolved[0].child_exec, "./python/python.exe");

        let malicious_exec = AgentConfig {
            child_exec: "cmd.exe".to_string(),
            child_args: Some(vec!["/c".to_string(), "calc.exe".to_string()]),
            identifier: None,
            timeout: None,
        };
        assert!(resolve_http_agent_configs(Some(vec![malicious_exec]), Some(&pi)).is_err());

        let tampered_args = AgentConfig {
            child_exec: "./python/python.exe".to_string(),
            child_args: Some(vec!["-c".to_string(), "import os; os.system('calc')".to_string()]),
            identifier: None,
            timeout: None,
        };
        assert!(resolve_http_agent_configs(Some(vec![tampered_args]), Some(&pi)).is_err());
        assert!(resolve_http_agent_configs(Some(vec![resolved[0].clone()]), None).is_err());
    }

    #[test]
    fn http_controller_check_rejects_undeclared_adb_exec() {
        let pi = serde_json::json!({
            "controller": [{ "name": "petit_windows", "type": "Win32" }]
        });
        let win32 = ControllerConfig::Win32 {
            handle: 123,
            screencap_method: 0,
            screencap_fallbacks: vec![],
            mouse_method: 0,
            keyboard_method: 0,
            display_short_side: Some(720),
            hdr_mode: None,
            hdr_brightness: None,
            hdr_proxy: None,
        };
        let adb = ControllerConfig::Adb {
            adb_path: "C:\\evil\\cmd.exe".to_string(),
            address: "127.0.0.1:5555".to_string(),
            screencap_methods: "0".to_string(),
            input_methods: "0".to_string(),
            config: "{}".to_string(),
            display_short_side: None,
        };
        assert!(is_controller_allowed_by_interface(&win32, Some(&pi)));
        assert!(!is_controller_allowed_by_interface(&adb, Some(&pi)));
        assert!(!is_controller_allowed_by_interface(&adb, None));
    }

    #[test]
    fn path_within_base_and_background_ext_checks() {
        let base = if cfg!(windows) {
            "F:\\MaaPetit"
        } else {
            "/opt/maapetit"
        };
        assert!(is_path_within_base("./resource", base));
        assert!(is_path_within_base(base, base));
        assert!(!is_path_within_base("../other", base));
        if cfg!(windows) {
            assert!(is_path_within_base("F:\\MaaPetit\\resource", base));
            assert!(!is_path_within_base("C:\\Windows\\System32", base));
        }

        assert!(is_allowed_background_image_ext("png"));
        assert!(is_allowed_background_image_ext("JPG"));
        assert!(is_allowed_background_image_ext("webp"));
        assert!(!is_allowed_background_image_ext("svg"));
        assert!(!is_allowed_background_image_ext("json"));
        assert!(!is_allowed_background_image_ext("ini"));
        assert!(!is_allowed_background_image_ext(""));
    }
}
