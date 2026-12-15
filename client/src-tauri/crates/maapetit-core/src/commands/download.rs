//! 下载相关命令
//!
//! 提供流式文件下载功能，支持进度回调和取消

use log::{error, info, warn};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::events::{CoreEvent, EventBus};

use super::app_config::AppConfigState;
use super::credential::{self, CredentialKind};
use super::types::GitHubRelease;
use super::update_mirrors::{self, AssetIntegrity};
use reqwest::header::{ACCEPT, AUTHORIZATION};

use super::types::{DownloadProgressEvent, DownloadResult};
use super::update::move_to_old_folder;
use super::utils::build_user_agent;

/// GitHub API 请求失败的结构化原因，直接序列化给前端。
/// 前端只依赖 `code`，其余字段用于展示和日志。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum GitHubFetchError {
    RateLimited { reset_at: Option<i64> },
    Unauthorized { message: String },
    Forbidden { status: u16, message: String },
    NotFound { message: String },
    Http { status: u16, message: String },
    Network { message: String },
    InvalidResponse { message: String },
    AllSourcesFailed { message: String },
}

impl std::fmt::Display for GitHubFetchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            GitHubFetchError::RateLimited { reset_at } => match reset_at {
                Some(reset_at) => write!(f, "GitHub API 已限流（重置时间 {reset_at}）"),
                None => write!(f, "GitHub API 已限流"),
            },
            GitHubFetchError::Unauthorized { message } => write!(f, "{message}"),
            GitHubFetchError::Forbidden { status, message } => {
                write!(f, "GitHub API 拒绝访问 (HTTP {status}): {message}")
            }
            GitHubFetchError::NotFound { message } => write!(f, "{message}"),
            GitHubFetchError::Http { status, message } => {
                write!(f, "GitHub API 返回 HTTP {status}: {message}")
            }
            GitHubFetchError::Network { message } => write!(f, "{message}"),
            GitHubFetchError::InvalidResponse { message } => write!(f, "{message}"),
            GitHubFetchError::AllSourcesFailed { message } => write!(f, "{message}"),
        }
    }
}

/// 越靠前的错误越能解释“为什么更新失败”，优先级越高。
fn github_error_priority(error: &GitHubFetchError) -> u8 {
    match error {
        GitHubFetchError::RateLimited { .. } => 0,
        GitHubFetchError::Unauthorized { .. } => 1,
        GitHubFetchError::Forbidden { .. } => 2,
        GitHubFetchError::NotFound { .. } => 3,
        GitHubFetchError::Http { .. } => 4,
        GitHubFetchError::InvalidResponse { .. } => 5,
        GitHubFetchError::Network { .. } => 6,
        GitHubFetchError::AllSourcesFailed { .. } => 7,
    }
}

/// 系统代理和直连都可能标记为 GitHub 直连；只保留最能说明问题的错误，
/// 避免后面的直连 Network 覆盖前面代理线路返回的 RateLimited。
fn remember_direct_error(slot: &mut Option<GitHubFetchError>, error: &GitHubFetchError) {
    let should_replace = slot.as_ref().is_none_or(|existing| {
        github_error_priority(error) < github_error_priority(existing)
    });
    if should_replace {
        *slot = Some(error.clone());
    }
}

fn truncate_error_body(text: &str) -> String {
    let trimmed = text.trim();
    let truncated: String = trimmed.chars().take(300).collect();
    if trimmed.chars().count() > 300 {
        format!("{truncated}…")
    } else {
        truncated
    }
}

fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

/// 进度上报任务的守卫，在函数任意返回路径上都能确保发送停止信号
struct ProgressEmitterGuard(Option<tokio::sync::oneshot::Sender<()>>);

impl Drop for ProgressEmitterGuard {
    fn drop(&mut self) {
        if let Some(tx) = self.0.take() {
            let _ = tx.send(());
        }
    }
}

/// 临时文件清理守卫，在函数异常退出时自动删除 .downloading 半成品。
/// 成功重命名后需调用 `disarm()`，避免 drop 时冗余的 `remove_file`。
struct TempFileGuard {
    path: Option<PathBuf>,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    /// 成功重命名后调用，使 drop 时不再尝试删除（文件已移至目标路径）。
    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(p) = self.path.take() {
            // 必须同步删除，避免竞态条件：
            // 如果异步删除，可能在下一次下载创建同名临时文件后才执行，导致误删。
            let _ = std::fs::remove_file(&p);
        }
    }
}

/// 全局下载取消标志
static DOWNLOAD_CANCELLED: AtomicBool = AtomicBool::new(false);
/// 当前下载的 session ID，用于区分不同的下载任务
static CURRENT_DOWNLOAD_SESSION: AtomicU64 = AtomicU64::new(0);

/// 检测当前 URL 对应的系统代理（优先读取 Windows Internet Settings，其次环境变量）。
///
/// 对 localhost / 127.0.0.1 等本地地址提前返回 `None`，
/// 避免本地服务请求被注册表或环境变量劫持。
pub(crate) fn detect_system_proxy_for_url(target_url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(target_url).ok()?;
    let scheme = parsed.scheme();
    let host = parsed.host_str()?.to_ascii_lowercase();

    // 本地地址不走任何代理，避免请求被注册表或环境变量劫持。
    if is_local_host(&host) {
        return None;
    }

    #[cfg(windows)]
    if let Some(proxy) = detect_windows_registry_proxy(scheme, &host) {
        return Some(proxy);
    }

    detect_env_proxy(scheme, &host)
}

#[cfg(windows)]
fn detect_windows_registry_proxy(scheme: &str, host: &str) -> Option<String> {
    use winsafe::co::{KEY, REG_OPTION};
    use winsafe::{RegistryValue, HKEY};

    let key = HKEY::CURRENT_USER
        .RegOpenKeyEx(
            Some(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings"),
            REG_OPTION::NoValue,
            KEY::QUERY_VALUE,
        )
        .ok()?;

    let enabled = matches!(
        key.RegQueryValueEx(Some("ProxyEnable")),
        Ok(RegistryValue::Dword(v)) if v != 0
    );
    if !enabled {
        return None;
    }

    let proxy_server = match key.RegQueryValueEx(Some("ProxyServer")) {
        Ok(RegistryValue::Sz(s)) | Ok(RegistryValue::ExpandSz(s)) => s,
        _ => return None,
    };

    if let Ok(RegistryValue::Sz(override_list)) | Ok(RegistryValue::ExpandSz(override_list)) =
        key.RegQueryValueEx(Some("ProxyOverride"))
    {
        if host_matches_proxy_override(host, &override_list) {
            return None;
        }
    }

    parse_windows_proxy_server(&proxy_server, scheme)
}

fn detect_env_proxy(scheme: &str, host: &str) -> Option<String> {
    let no_proxy = std::env::var("NO_PROXY")
        .or_else(|_| std::env::var("no_proxy"))
        .unwrap_or_default();
    if !no_proxy.is_empty() && host_matches_no_proxy(host, &no_proxy) {
        return None;
    }

    let keys: &[&str] = if scheme.eq_ignore_ascii_case("https") {
        &[
            "HTTPS_PROXY",
            "https_proxy",
            "ALL_PROXY",
            "all_proxy",
            "HTTP_PROXY",
            "http_proxy",
        ]
    } else {
        &["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]
    };

    for key in keys {
        if let Ok(value) = std::env::var(key) {
            if let Some(normalized) = normalize_proxy_url(&value, false) {
                return Some(normalized);
            }
        }
    }
    None
}

fn parse_windows_proxy_server(raw: &str, scheme: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    if trimmed.contains('=') {
        let mut http_proxy = None;
        let mut https_proxy = None;
        let mut socks_proxy = None;

        for entry in trimmed.split(';') {
            let entry = entry.trim();
            let Some((proto, addr)) = entry.split_once('=') else {
                continue;
            };
            let proto = proto.trim().to_ascii_lowercase();
            let addr = addr.trim();
            if addr.is_empty() {
                continue;
            }
            match proto.as_str() {
                // WinINET `https=127.0.0.1:7890` means an HTTP CONNECT proxy for HTTPS traffic.
                "https" => https_proxy = normalize_proxy_url(addr, false),
                "http" => http_proxy = normalize_proxy_url(addr, false),
                "socks" | "socks5" => socks_proxy = normalize_proxy_url(addr, true),
                _ => {}
            }
        }

        if scheme.eq_ignore_ascii_case("https") {
            https_proxy.or(http_proxy).or(socks_proxy)
        } else {
            http_proxy.or(socks_proxy)
        }
    } else {
        normalize_proxy_url(trimmed, false)
    }
}

fn normalize_proxy_url(raw: &str, default_socks: bool) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let normalized = if let Some(rest) = trimmed.strip_prefix("socks://") {
        format!("socks5h://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("socks5://") {
        format!("socks5h://{rest}")
    } else if trimmed.contains("://") {
        trimmed.to_string()
    } else if default_socks {
        format!("socks5h://{trimmed}")
    } else {
        format!("http://{trimmed}")
    };

    reqwest::Proxy::all(&normalized).ok()?;
    Some(normalized)
}

fn wildcard_matches(pattern: &str, text: &str) -> bool {
    let p = pattern.as_bytes();
    let t = text.as_bytes();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_p, mut star_t) = (None, 0usize);

    while ti < t.len() {
        if pi < p.len() && p[pi].eq_ignore_ascii_case(&t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == b'*' {
            star_p = Some(pi);
            pi += 1;
            star_t = ti;
        } else if let Some(sp) = star_p {
            pi = sp + 1;
            star_t += 1;
            ti = star_t;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == b'*' {
        pi += 1;
    }
    pi == p.len()
}

fn is_local_host(host: &str) -> bool {
    !host.contains('.')
        || host.eq_ignore_ascii_case("localhost")
        || host == "127.0.0.1"
        || host == "::1"
        || host == "[::1]"
}

fn host_matches_proxy_override(host: &str, override_list: &str) -> bool {
    let host_clean = host.trim_matches(|c| c == '[' || c == ']');
    for raw_rule in override_list.split([';', ',']) {
        let rule = raw_rule.trim();
        if rule.is_empty() {
            continue;
        }
        if rule.eq_ignore_ascii_case("<local>") {
            if is_local_host(host_clean) {
                return true;
            }
            continue;
        }
        // Strip optional scheme and port from override entry.
        let without_scheme = rule.split_once("://").map(|(_, rest)| rest).unwrap_or(rule);
        let pattern = without_scheme
            .split('/')
            .next()
            .unwrap_or(without_scheme)
            .split(':')
            .next()
            .unwrap_or(without_scheme)
            .trim();
        if pattern.is_empty() {
            continue;
        }
        if pattern.contains('*') {
            if wildcard_matches(pattern, host_clean) {
                return true;
            }
        } else {
            let trimmed = pattern.trim_start_matches('.');
            if host_clean.eq_ignore_ascii_case(trimmed)
                || host_clean
                    .to_ascii_lowercase()
                    .ends_with(&format!(".{}", trimmed.to_ascii_lowercase()))
            {
                return true;
            }
        }
    }
    false
}

fn host_matches_no_proxy(host: &str, no_proxy: &str) -> bool {
    if no_proxy.split([',', ';']).any(|rule| rule.trim() == "*") {
        return true;
    }
    host_matches_proxy_override(host, no_proxy)
}

pub(crate) fn describe_proxy(proxy: &str) -> String {
    match reqwest::Url::parse(proxy) {
        Ok(parsed) => {
            let host = parsed.host_str().unwrap_or("");
            match parsed.port() {
                Some(port) => format!("{}://{}:{}", parsed.scheme(), host, port),
                None => format!("{}://{}", parsed.scheme(), host),
            }
        }
        Err(_) => "proxy".to_string(),
    }
}

fn host_of_url(url: &str) -> String {
    reqwest::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_owned))
        .unwrap_or_default()
}

struct RequestRoute {
    url: String,
    proxy: Option<String>,
    is_github_direct: bool,
    label: String,
}

fn build_github_routes(
    direct_url: &str,
    mirrors: Vec<String>,
    explicit_proxy: Option<&str>,
    custom_mirrors_only: bool,
    custom_only_mirrors: Vec<String>,
) -> Vec<RequestRoute> {
    if custom_mirrors_only && !custom_only_mirrors.is_empty() {
        return custom_only_mirrors
            .into_iter()
            .map(|url| {
                let label = host_of_url(&url);
                RequestRoute {
                    url,
                    proxy: None,
                    is_github_direct: false,
                    label,
                }
            })
            .collect();
    }

    let mut routes = Vec::new();
    let direct_host = host_of_url(direct_url);
    if let Some(proxy) = explicit_proxy.map(str::trim).filter(|s| !s.is_empty()) {
        routes.push(RequestRoute {
            url: direct_url.to_string(),
            proxy: Some(proxy.to_string()),
            is_github_direct: true,
            label: format!("{direct_host} (代理)"),
        });
    } else {
        if let Some(sys_proxy) = detect_system_proxy_for_url(direct_url) {
            info!(
                "[更新网络] 检测到系统代理，优先尝试: {} -> {}",
                direct_host,
                describe_proxy(&sys_proxy)
            );
            routes.push(RequestRoute {
                url: direct_url.to_string(),
                proxy: Some(sys_proxy),
                is_github_direct: true,
                label: format!("{direct_host} (系统代理)"),
            });
        }
        routes.push(RequestRoute {
            url: direct_url.to_string(),
            proxy: None,
            is_github_direct: true,
            label: direct_host,
        });
    }

    for mirror_url in mirrors {
        let label = host_of_url(&mirror_url);
        routes.push(RequestRoute {
            url: mirror_url,
            proxy: None,
            is_github_direct: false,
            label,
        });
    }
    routes
}

/// 获取 GitHub Release 列表的核心实现（不依赖 Tauri）。
///
/// PAT 由 Rust 侧从系统凭据库读取，前端不再传递明文 Token。
pub async fn get_github_releases_impl(
    state: &AppConfigState,
    owner: String,
    repo: String,
    proxy_url: Option<String>,
    custom_mirrors: Option<Vec<String>>,
    custom_mirrors_only: Option<bool>,
) -> Result<Vec<GitHubRelease>, GitHubFetchError> {
    let github_pat = resolve_github_pat(state)?;
    get_github_releases_with_pat(
        owner,
        repo,
        github_pat.as_deref(),
        proxy_url,
        custom_mirrors,
        custom_mirrors_only,
    )
    .await
}

/// 从系统凭据库解析 GitHub PAT。
///
/// 未配置 PAT 时返回 `None`（匿名请求）；只有“配置过但凭据库不可用”才报错，
/// 避免 Linux 没有 Secret Service 时连匿名查更新都被阻断。
fn resolve_github_pat(state: &AppConfigState) -> Result<Option<String>, GitHubFetchError> {
    credential::get_credential_if_configured(state, CredentialKind::GithubPat).map_err(|message| {
        GitHubFetchError::Network {
            message: format!("GitHub Token 读取失败：{message}"),
        }
    })
}

/// 内部实现：允许调用方显式传入 PAT（或 None 表示匿名）。
pub(crate) async fn get_github_releases_with_pat(
    owner: String,
    repo: String,
    github_pat: Option<&str>,
    proxy_url: Option<String>,
    custom_mirrors: Option<Vec<String>>,
    custom_mirrors_only: Option<bool>,
) -> Result<Vec<GitHubRelease>, GitHubFetchError> {
    let url = format!(
        "https://api.github.com/repos/{}/{}/releases?per_page=20",
        owner, repo
    );

    let official_repository = format!("{owner}/{repo}") == update_mirrors::CONFIG.repository;
    let custom_only_sources = if official_repository && custom_mirrors_only.unwrap_or(false) {
        update_mirrors::custom_metadata_mirrors(&url, custom_mirrors.as_deref())
    } else {
        Vec::new()
    };
    let mirrors = if official_repository {
        update_mirrors::metadata_mirrors(&url, custom_mirrors.as_deref())
    } else {
        Vec::new()
    };
    let routes = build_github_routes(
        &url,
        mirrors,
        proxy_url.as_deref(),
        custom_mirrors_only.unwrap_or(false),
        custom_only_sources,
    );

    let mut errors = Vec::new();
    let mut direct_error: Option<GitHubFetchError> = None;
    for route in &routes {
        // Credentials belong only to GitHub itself.
        let result = fetch_releases(
            &route.url,
            if route.is_github_direct {
                github_pat
            } else {
                None
            },
            route.proxy.as_deref(),
        )
        .await;
        match result {
            Ok(releases)
                if releases
                    .iter()
                    .any(|release| !release.draft && !release.assets.is_empty()) =>
            {
                info!("[检查更新] 线路可用: {} ({})", route.label, route.url);
                update_mirrors::remember(&releases);
                return Ok(releases);
            }
            Ok(_) => errors.push(format!("{}: 未找到发布包", route.label)),
            Err(error) => {
                warn!("[检查更新] 线路失败: {}: {}", route.label, error);
                if route.is_github_direct {
                    remember_direct_error(&mut direct_error, &error);
                }
                errors.push(format!("{}: {error}", route.label));
            }
        }
    }
    // GitHub 是免费线路的主线路，优先把它的结构化错误（尤其限流）返回给前端。
    if let Some(error) = direct_error {
        return Err(error);
    }
    Err(GitHubFetchError::AllSourcesFailed {
        message: errors.join("; "),
    })
}

pub(crate) fn build_http_client(
    proxy_url: Option<&str>,
    connect_timeout: std::time::Duration,
    timeout: std::time::Duration,
    read_timeout: Option<std::time::Duration>,
) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .user_agent(build_user_agent())
        .connect_timeout(connect_timeout)
        .timeout(timeout)
        .no_proxy();
    if let Some(rt) = read_timeout {
        builder = builder.read_timeout(rt);
    }
    if let Some(proxy) = proxy_url.filter(|s| !s.is_empty()) {
        let reqwest_proxy = reqwest::Proxy::all(proxy).map_err(|e| {
            error!("代理配置失败: {} (代理地址: {})", e, describe_proxy(proxy));
            format!(
                "代理配置失败: {}。请检查代理格式是否正确（支持 http:// 或 socks5://）",
                e
            )
        })?;
        builder = builder.proxy(reqwest_proxy);
    }
    builder
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败: {}", e))
}

async fn fetch_releases(
    url: &str,
    github_pat: Option<&str>,
    proxy_url: Option<&str>,
) -> Result<Vec<GitHubRelease>, GitHubFetchError> {
    let client = build_http_client(
        proxy_url,
        std::time::Duration::from_secs(8),
        std::time::Duration::from_secs(20),
        None,
    )
    .map_err(|message| GitHubFetchError::Network { message })?;
    let mut request = client
        .get(url)
        .header(ACCEPT, "application/vnd.github+json");
    if let Some(pat) = github_pat.filter(|s| !s.trim().is_empty()) {
        request = request.header(AUTHORIZATION, format!("Bearer {}", pat.trim()));
    }
    let response = request
        .send()
        .await
        .map_err(|e| GitHubFetchError::Network {
            message: e.without_url().to_string(),
        })?;

    let status = response.status();
    let headers = response.headers();
    let remaining = headers
        .get("x-ratelimit-remaining")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u32>().ok());
    let reset_at = headers
        .get("x-ratelimit-reset")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<i64>().ok());
    let retry_after = headers
        .get("retry-after")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<i64>().ok());

    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(GitHubFetchError::Unauthorized {
            message: "GitHub Token 无效或已过期".to_string(),
        });
    }

    if status == reqwest::StatusCode::FORBIDDEN || status == reqwest::StatusCode::TOO_MANY_REQUESTS
    {
        // 主限额耗尽时 GitHub 返回 403 + x-ratelimit-remaining: 0；
        // 二级限额可能返回 429 或 retry-after。
        if remaining == Some(0) {
            return Err(GitHubFetchError::RateLimited { reset_at });
        }
        if let Some(seconds) = retry_after {
            return Err(GitHubFetchError::RateLimited {
                reset_at: Some(unix_now() + seconds.max(0)),
            });
        }
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Err(GitHubFetchError::RateLimited { reset_at });
        }
        let body = response.text().await.unwrap_or_default();
        return Err(GitHubFetchError::Forbidden {
            status: status.as_u16(),
            message: truncate_error_body(&body),
        });
    }

    if status == reqwest::StatusCode::NOT_FOUND {
        return Err(GitHubFetchError::NotFound {
            message: format!("GitHub API 返回 404: {url}"),
        });
    }

    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        return Err(GitHubFetchError::Http {
            status: status.as_u16(),
            message: truncate_error_body(&body),
        });
    }

    // A mirror index contains only release metadata, never full file manifests.
    if response.content_length().unwrap_or(0) > 8 * 1024 * 1024 {
        return Err(GitHubFetchError::InvalidResponse {
            message: "版本索引过大".to_string(),
        });
    }
    response
        .json()
        .await
        .map_err(|e| GitHubFetchError::InvalidResponse {
            message: format!("版本索引无效: {e}"),
        })
}

async fn fetch_release_from_sha256sums(
    owner: &str,
    repo: &str,
    tag: &str,
    proxy_url: Option<&str>,
    custom_mirrors: Option<&[String]>,
    custom_mirrors_only: bool,
) -> Result<Option<GitHubRelease>, String> {
    let Some(checksums_url) = update_mirrors::sha256sums_url(owner, repo, tag) else {
        return Ok(None);
    };
    let custom_only_sources = if custom_mirrors_only {
        update_mirrors::custom_download_mirrors(&checksums_url, custom_mirrors)
    } else {
        Vec::new()
    };
    let mirrors = update_mirrors::download_mirrors(&checksums_url, custom_mirrors);
    let routes = build_github_routes(
        &checksums_url,
        mirrors,
        proxy_url,
        custom_mirrors_only,
        custom_only_sources,
    );

    let mut errors = Vec::new();
    for route in &routes {
        let client = match build_http_client(
            route.proxy.as_deref(),
            std::time::Duration::from_secs(8),
            std::time::Duration::from_secs(15),
            None,
        ) {
            Ok(c) => c,
            Err(err) => {
                errors.push(format!("{}: {err}", route.label));
                continue;
            }
        };
        let response = match client.get(&route.url).send().await {
            Ok(resp) => resp,
            Err(err) => {
                let err = err.without_url().to_string();
                warn!("[检查更新] SHA256SUMS 线路失败: {}: {}", route.label, err);
                errors.push(format!("{}: {}", route.label, err));
                continue;
            }
        };
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            errors.push(format!("{}: 404", route.label));
            continue;
        }
        let response = match response.error_for_status() {
            Ok(resp) => resp,
            Err(err) => {
                errors.push(format!("{}: {}", route.label, err.without_url()));
                continue;
            }
        };
        if response.content_length().unwrap_or(0) > 1024 * 1024 {
            errors.push(format!("{}: 校验清单过大", route.label));
            continue;
        }
        let content = match response.text().await {
            Ok(text) => text,
            Err(err) => {
                errors.push(format!("{}: {err}", route.label));
                continue;
            }
        };
        if let Some(release) = update_mirrors::parse_sha256sums_release(owner, repo, tag, &content)
        {
            info!(
                "[检查更新] 通过 SHA256SUMS 兜底解析版本 {}: {} ({} 个文件)",
                tag,
                route.label,
                release.assets.len()
            );
            update_mirrors::remember(std::slice::from_ref(&release));
            return Ok(Some(release));
        }
        errors.push(format!("{}: 校验清单格式无效", route.label));
    }

    if errors.is_empty() {
        Ok(None)
    } else {
        Err(format!("SHA256SUMS 兜底失败: {}", errors.join("; ")))
    }
}

/// 根据版本号获取 GitHub Release 的核心实现（不依赖 Tauri）。
/// 当 GitHub API 触发限流或不可用时，自动回退读取官方发布的 `SHA256SUMS.txt` 清单。
/// PAT 由 Rust 侧从系统凭据库读取，前端不再传递明文 Token。
pub async fn get_github_release_by_version_impl(
    state: &AppConfigState,
    owner: String,
    repo: String,
    target_version: String,
    proxy_url: Option<String>,
    custom_mirrors: Option<Vec<String>>,
    custom_mirrors_only: Option<bool>,
) -> Result<Option<GitHubRelease>, GitHubFetchError> {
    let github_pat = resolve_github_pat(state)?;
    get_github_release_by_version_with_pat(
        owner,
        repo,
        target_version,
        github_pat.as_deref(),
        proxy_url,
        custom_mirrors,
        custom_mirrors_only,
    )
    .await
}

/// 内部实现：允许调用方显式传入 PAT（或 None 表示匿名）。
pub(crate) async fn get_github_release_by_version_with_pat(
    owner: String,
    repo: String,
    target_version: String,
    github_pat: Option<&str>,
    proxy_url: Option<String>,
    custom_mirrors: Option<Vec<String>>,
    custom_mirrors_only: Option<bool>,
) -> Result<Option<GitHubRelease>, GitHubFetchError> {
    let normalize = |v: &str| {
        v.trim_start_matches(['v', 'V'])
            .to_lowercase()
    };
    let target_normalized = normalize(&target_version);

    let api_result = get_github_releases_with_pat(
        owner.clone(),
        repo.clone(),
        github_pat,
        proxy_url.clone(),
        custom_mirrors.clone(),
        custom_mirrors_only,
    )
    .await;

    let api_error = match api_result {
        Ok(releases) => {
            for release in releases {
                if !release.draft && normalize(&release.tag_name) == target_normalized {
                    info!(
                        "找到匹配的 Release: {} (tag: {})",
                        release.name, release.tag_name
                    );
                    return Ok(Some(release));
                }
            }
            None
        }
        Err(err) => {
            warn!(
                "GitHub API 查询版本 {} 失败，尝试 SHA256SUMS 兜底: {}",
                target_version, err
            );
            Some(err)
        }
    };

    if format!("{owner}/{repo}") == update_mirrors::CONFIG.repository
        && !target_normalized.is_empty()
    {
        let tag = format!("v{}", target_version.trim_start_matches(['v', 'V']));
        match fetch_release_from_sha256sums(
            &owner,
            &repo,
            &tag,
            proxy_url.as_deref(),
            custom_mirrors.as_deref(),
            custom_mirrors_only.unwrap_or(false),
        )
        .await
        {
            Ok(Some(release)) => return Ok(Some(release)),
            Ok(None) => {}
            Err(fallback_err) => {
                if let Some(err) = api_error.as_ref() {
                    // 保留限流/Token 无效等可操作错误，其余兜底失败合并为通用错误。
                    if matches!(
                        err,
                        GitHubFetchError::RateLimited { .. }
                            | GitHubFetchError::Unauthorized { .. }
                    ) {
                        return Err(err.clone());
                    }
                    return Err(GitHubFetchError::AllSourcesFailed {
                        message: format!("{err}; {fallback_err}"),
                    });
                }
                warn!("{}", fallback_err);
            }
        }
    } else if let Some(err) = api_error {
        return Err(err);
    }

    warn!("未找到匹配的 Release: target_version={}", target_version);
    Ok(None)
}

/// 流式下载文件核心实现，支持进度回调和取消（不依赖 Tauri）。
///
/// 使用 reqwest 进行流式下载，直接写入文件而不经过内存缓冲，
/// 解决 JavaScript 下载大文件时的性能问题。
///
/// 返回 DownloadResult，包含 session_id 和实际保存路径。
/// 如果检测到重定向后的 URL 或 Content-Disposition 包含正确的文件名，
/// 会使用该文件名保存（替换原始 save_path 的文件名部分）。
#[allow(clippy::too_many_arguments)]
pub async fn download_file_impl(
    events: Arc<EventBus>,
    url: String,
    save_path: String,
    total_size: Option<u64>,
    proxy_url: Option<String>,
    expected_sha256: Option<String>,
    custom_mirrors: Option<Vec<String>>,
    custom_mirrors_only: Option<bool>,
) -> Result<DownloadResult, String> {
    let session_id = CURRENT_DOWNLOAD_SESSION.fetch_add(1, Ordering::SeqCst) + 1;
    DOWNLOAD_CANCELLED.store(false, Ordering::SeqCst);
    let official_asset = update_mirrors::release_asset(&url);
    let supplied_integrity = expected_sha256
        .map(|hash| {
            if hash.len() != 64 || !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return Err("下载校验值无效".to_string());
            }
            Ok(AssetIntegrity {
                size: total_size.unwrap_or(0),
                sha256: hash.to_ascii_lowercase(),
            })
        })
        .transpose()?;
    let mut expected = update_mirrors::integrity(&url).or(supplied_integrity);
    if let Some((tag, _)) = official_asset.as_ref() {
        if expected.is_none() {
            let (owner, repo) = update_mirrors::CONFIG.repository.split_once('/').unwrap();
            let sha_lookup = fetch_release_from_sha256sums(
                owner,
                repo,
                tag,
                proxy_url.as_deref(),
                custom_mirrors.as_deref(),
                custom_mirrors_only.unwrap_or(false),
            );
            tokio::select! {
                _ = download_cancelled(session_id) => return Err("下载已取消".into()),
                _ = sha_lookup => {}
            }
            expected = update_mirrors::integrity(&url);
        }
        if expected.is_none() {
            let (owner, repo) = update_mirrors::CONFIG.repository.split_once('/').unwrap();
            let lookup = get_github_releases_with_pat(
                owner.into(),
                repo.into(),
                None,
                proxy_url.clone(),
                custom_mirrors.clone(),
                custom_mirrors_only,
            );
            tokio::select! {
                _ = download_cancelled(session_id) => return Err("下载已取消".into()),
                _ = lookup => {}
            }
            expected = update_mirrors::integrity(&url);
        }
    }
    let custom_only_sources = if expected.is_some() && custom_mirrors_only.unwrap_or(false) {
        update_mirrors::custom_download_mirrors(&url, custom_mirrors.as_deref())
    } else {
        Vec::new()
    };
    let use_custom_only = !custom_only_sources.is_empty();
    let mut has_sf_backup = false;
    let mut candidates: Vec<DownloadSource> = if use_custom_only {
        custom_only_sources
            .into_iter()
            .map(|source_url| DownloadSource {
                label: host_of_url(&source_url),
                url: source_url,
                proxy: None,
                is_original: false,
                speed: None,
            })
            .collect()
    } else {
        let mut all = Vec::new();
        let direct_host = host_of_url(&url);
        if let Some(proxy) = proxy_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            all.push(DownloadSource {
                url: url.clone(),
                proxy: Some(proxy.to_string()),
                label: format!("{direct_host} (代理)"),
                is_original: true,
                speed: None,
            });
        } else if official_asset.is_some() {
            if let Some(sys_proxy) = detect_system_proxy_for_url(&url) {
                info!(
                    "[下载] 检测到系统代理，优先尝试: {} -> {}",
                    direct_host,
                    describe_proxy(&sys_proxy)
                );
                all.push(DownloadSource {
                    url: url.clone(),
                    proxy: Some(sys_proxy),
                    label: format!("{direct_host} (系统代理)"),
                    is_original: true,
                    speed: None,
                });
            }
            all.push(DownloadSource {
                url: url.clone(),
                proxy: None,
                label: direct_host,
                is_original: true,
                speed: None,
            });
        } else {
            // Non-GitHub downloads (e.g. MirrorChyan CDN) try direct first for domestic speed,
            // falling back to the detected system proxy only if direct fails.
            all.push(DownloadSource {
                url: url.clone(),
                proxy: None,
                label: direct_host.clone(),
                is_original: true,
                speed: None,
            });
            if let Some(sys_proxy) = detect_system_proxy_for_url(&url) {
                all.push(DownloadSource {
                    url: url.clone(),
                    proxy: Some(sys_proxy),
                    label: format!("{direct_host} (系统代理)"),
                    is_original: true,
                    speed: None,
                });
            }
        }
        // Public/custom mirrors require a published SHA-256; never install unchecked mirror data.
        if expected.is_some() {
            let mirrors = update_mirrors::download_mirrors(&url, custom_mirrors.as_deref());
            has_sf_backup = update_mirrors::has_sourceforge_backup() && !mirrors.is_empty();
            for mirror_url in mirrors {
                all.push(DownloadSource {
                    label: host_of_url(&mirror_url),
                    url: mirror_url,
                    proxy: None,
                    is_original: false,
                    speed: None,
                });
            }
        }
        all
    };
    let probe_count = candidates.len().saturating_sub(usize::from(has_sf_backup));
    if !use_custom_only
        && official_asset.is_some()
        && expected
            .as_ref()
            .is_some_and(|asset| asset.size > 1024 * 1024)
        && probe_count > 1
    {
        events.emit(CoreEvent::DownloadProgress(DownloadProgressEvent {
            session_id,
            source_name: "正在选择下载线路".into(),
            downloaded_size: 0,
            total_size: expected.as_ref().map_or(0, |asset| asset.size),
            speed: 0,
            progress: 0.0,
        }));
        tokio::select! {
            _ = download_cancelled(session_id) => return Err("下载已取消".into()),
            _ = rank_download_sources(
                &mut candidates,
                expected.as_ref().unwrap().size,
                probe_count,
            ) => {}
        }
    }
    let mut errors = Vec::new();
    for (index, candidate) in candidates.iter().enumerate() {
        let source = &candidate.url;
        if is_download_cancelled(session_id) {
            return Err("下载已取消".into());
        }
        let name = &candidate.label;
        info!(
            "[下载] 使用线路: {} ({}/{})",
            name,
            index + 1,
            candidates.len()
        );
        let result = download_file_attempt(
            Arc::clone(&events),
            source.clone(),
            name.clone(),
            save_path.clone(),
            total_size,
            candidate.proxy.clone(),
            session_id,
            expected.clone(),
            official_asset.is_some(),
            index + 1 < candidates.len(),
            candidates.get(index + 1).and_then(|source| source.speed),
        )
        .await;
        match result {
            Ok(result) => return Ok(result),
            Err(error) => {
                if is_download_cancelled(session_id) {
                    return Err("下载已取消".into());
                }
                // Disk errors cannot be repaired by changing the download source.
                if ["无法创建", "写入", "磁盘", "刷新", "同步", "重命名"]
                    .iter()
                    .any(|prefix| error.starts_with(prefix))
                {
                    return Err(error);
                }
                warn!("[下载] 线路失败: {}: {}", name, error);
                errors.push(format!("{name}: {error}"));
            }
        }
    }
    Err(format!("所有下载线路均不可用: {}", errors.join("; ")))
}

struct DownloadSource {
    url: String,
    proxy: Option<String>,
    label: String,
    is_original: bool,
    speed: Option<u64>,
}

/// Compare only GitHub and the free GH-Proxy nodes; paid-capacity backups stay last.
async fn rank_download_sources(sources: &mut [DownloadSource], size: u64, probe_count: usize) {
    let count = probe_count.min(sources.len());
    let speeds = futures_util::future::join_all(
        sources[..count]
            .iter()
            .map(|source| probe_download_speed(&source.url, source.proxy.as_deref(), size)),
    )
    .await;
    for (source, speed) in sources[..count].iter_mut().zip(speeds) {
        info!(
            "[下载测速] {}: {:?} KiB/s",
            source.label,
            speed.map(|s| s / 1024)
        );
        source.speed = speed;
    }
    // A mirror must be at least 20% faster to displace GitHub. Stable sorting
    // preserves configured fallback priority when probes fail or tie.
    sources[..count].sort_by_key(|source| {
        std::cmp::Reverse(
            source
                .speed
                .unwrap_or(0)
                .saturating_mul(if source.is_original { 120 } else { 100 }),
        )
    });
}

async fn probe_download_speed(url: &str, proxy: Option<&str>, size: u64) -> Option<u64> {
    use futures_util::StreamExt;
    use tokio::time::{Duration, Instant};

    const SAMPLE: u64 = 512 * 1024;
    // The outer deadline keeps partial samples from becoming reqwest errors.
    let client =
        build_http_client(proxy, Duration::from_secs(4), Duration::from_secs(7), None).ok()?;
    let start = Instant::now();
    let deadline = start + Duration::from_secs(6);
    let response = tokio::time::timeout_at(
        deadline,
        client
            .get(url)
            .header("Range", format!("bytes=0-{}", SAMPLE - 1))
            .send(),
    )
    .await
    .ok()?
    .ok()?;
    if ![
        reqwest::StatusCode::OK,
        reqwest::StatusCode::PARTIAL_CONTENT,
    ]
    .contains(&response.status())
        || response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.contains("text/") || value.contains("json"))
    {
        return None;
    }
    if response.status() == reqwest::StatusCode::PARTIAL_CONTENT {
        let range = format!("bytes 0-{}/{size}", SAMPLE - 1);
        if response
            .headers()
            .get("content-range")
            .and_then(|value| value.to_str().ok())
            != Some(range.as_str())
        {
            return None;
        }
    } else if response
        .content_length()
        .is_some_and(|length| length != size)
    {
        return None;
    }
    // Even servers ignoring Range are read only up to the sample limit. A slow
    // but live stream can still provide a useful estimate when the deadline ends.
    let mut stream = response.bytes_stream();
    let mut bytes = 0u64;
    loop {
        match tokio::time::timeout_at(deadline, stream.next()).await {
            Ok(Some(Ok(chunk))) => bytes += (chunk.len() as u64).min(SAMPLE - bytes),
            Ok(Some(Err(_))) => return None,
            Ok(None) | Err(_) => break,
        }
        if bytes >= SAMPLE {
            break;
        }
    }
    (bytes >= 32 * 1024).then(|| (bytes as f64 / start.elapsed().as_secs_f64().max(0.001)) as u64)
}

fn is_download_cancelled(session_id: u64) -> bool {
    DOWNLOAD_CANCELLED.load(Ordering::SeqCst)
        || CURRENT_DOWNLOAD_SESSION.load(Ordering::SeqCst) != session_id
}

async fn download_cancelled(session_id: u64) {
    while !is_download_cancelled(session_id) {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
}

#[allow(clippy::too_many_arguments)]
async fn download_file_attempt(
    events: Arc<EventBus>,
    url: String,
    source_name: String,
    save_path: String,
    total_size: Option<u64>,
    proxy_url: Option<String>,
    session_id: u64,
    expected: Option<AssetIntegrity>,
    fixed_filename: bool,
    try_next_if_slow: bool,
    next_source_speed: Option<u64>,
) -> Result<DownloadResult, String> {
    use futures_util::StreamExt;
    use std::io::Write;
    use tokio::time::{sleep, Duration};

    let save_path_obj = std::path::Path::new(&save_path);

    // 确保目录存在
    if let Some(parent) = save_path_obj.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("无法创建目录: {}", e))?;
    }

    // 构建 HTTP 客户端和请求
    if let Some(proxy) = proxy_url.as_deref().filter(|s| !s.is_empty()) {
        info!("[下载] 使用代理: {}", describe_proxy(proxy));
    } else {
        info!("[下载] 直连（无代理）");
    }
    let client = build_http_client(
        proxy_url.as_deref(),
        std::time::Duration::from_secs(10),
        std::time::Duration::from_secs(1800), // 30 分钟超时，足够下载大文件但防止无限挂起
        Some(std::time::Duration::from_secs(30)),
    )?;

    let response = tokio::select! {
        _ = download_cancelled(session_id) => return Err("下载已取消".into()),
        response = tokio::time::timeout(Duration::from_secs(25), client.get(&url).send()) => {
            response.map_err(|_| "连接线路超时".to_string())?
                .map_err(|e| format!("请求失败: {}", e.without_url()))?
        }
    };

    if !response.status().is_success() {
        return Err(format!("HTTP 错误: {}", response.status()));
    }

    // 尝试从 Content-Disposition header 或最终 URL 提取文件名
    if fixed_filename
        && response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.contains("text/html"))
    {
        return Err("线路返回了网页".into());
    }
    let detected_filename = if fixed_filename {
        None
    } else {
        extract_filename_from_response(&response)
    };
    if let Some(ref name) = detected_filename {
        info!("[下载] 检测到文件名: {}", name);
    }

    // 确定实际保存路径
    let actual_save_path = if let Some(ref filename) = detected_filename {
        // 使用检测到的文件名，保持原目录
        if let Some(parent) = save_path_obj.parent() {
            parent.join(filename).to_string_lossy().to_string()
        } else {
            filename.clone()
        }
    } else {
        save_path.clone()
    };

    let actual_save_path_obj = std::path::Path::new(&actual_save_path);

    // 使用包含 session_id 的临时文件名，避免取消后立即重试时新旧任务竞争同一临时文件
    let temp_path = format!("{}.{}.downloading", actual_save_path, session_id);
    let mut temp_guard = TempFileGuard::new(PathBuf::from(&temp_path));

    // 获取文件大小
    let content_length = response.content_length();
    let total = expected
        .as_ref()
        .map(|asset| asset.size)
        .filter(|size| *size > 0)
        .or_else(|| total_size.filter(|size| *size > 0))
        .or(content_length)
        .unwrap_or(0);

    // 有界通道将网络读取与磁盘写入解耦：
    // - 下载循环纯异步，不阻塞 runtime，可全速消费 TCP 流
    // - 写入线程用同步 BufWriter，单线程从头跑到尾，避免 tokio::fs 逐次 spawn_blocking 的调度开销
    let (write_tx, write_rx) = tokio::sync::mpsc::channel::<bytes::Bytes>(64);

    let temp_path_for_writer = temp_path.clone();
    let write_handle = tokio::task::spawn_blocking(move || -> Result<(), String> {
        let file = std::fs::File::create(&temp_path_for_writer)
            .map_err(|e| format!("无法创建文件: {}", e))?;
        let mut writer = std::io::BufWriter::with_capacity(512 * 1024, file);
        let mut write_rx = write_rx;
        while let Some(chunk) = write_rx.blocking_recv() {
            writer
                .write_all(&chunk)
                .map_err(|e| format!("写入文件失败: {}", e))?;
        }
        writer
            .flush()
            .map_err(|e| format!("刷新写入缓冲区失败: {}", e))?;
        writer
            .get_ref()
            .sync_all()
            .map_err(|e| format!("同步文件失败: {}", e))?;
        Ok(())
    });

    // 共享下载字节计数，用于独立的进度上报任务
    let downloaded_shared = Arc::new(AtomicU64::new(0));
    let downloaded_for_emitter = downloaded_shared.clone();

    // 启动独立任务定期上报进度，避免在下载循环中因 emit 阻塞导致”卡卡停停”
    let events_for_emitter = Arc::clone(&events);
    let source_for_emitter = source_name.clone();
    let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
    let progress_guard = ProgressEmitterGuard(Some(stop_tx));
    tokio::spawn(async move {
        let mut last_downloaded = 0u64;
        let mut last_instant = tokio::time::Instant::now();
        let mut smoothed_speed: f64 = 0.0;
        const EMA_ALPHA: f64 = 0.3;
        loop {
            tokio::select! {
                _ = &mut stop_rx => {
                    break;
                }
                _ = sleep(Duration::from_millis(100)) => {
                    let downloaded = downloaded_for_emitter.load(Ordering::Relaxed);
                    let now = tokio::time::Instant::now();
                    let elapsed = now.duration_since(last_instant);
                    if elapsed.as_millis() == 0 {
                        continue;
                    }

                    let bytes_in_interval = downloaded.saturating_sub(last_downloaded);
                    let instant_speed = if elapsed.as_secs_f64() > 0.0 {
                        bytes_in_interval as f64 / elapsed.as_secs_f64()
                    } else {
                        0.0
                    };

                    smoothed_speed = if smoothed_speed == 0.0 {
                        instant_speed
                    } else {
                        EMA_ALPHA * instant_speed + (1.0 - EMA_ALPHA) * smoothed_speed
                    };

                    let progress = if total > 0 {
                        ((downloaded as f64 / total as f64) * 100.0).min(100.0)
                    } else {
                        0.0
                    };

                    events_for_emitter.emit(CoreEvent::DownloadProgress(DownloadProgressEvent {
                        session_id,
                        source_name: source_for_emitter.clone(),
                        downloaded_size: downloaded,
                        total_size: total,
                        speed: smoothed_speed as u64,
                        progress,
                    }));

                    last_downloaded = downloaded;
                    last_instant = now;
                }
            }
        }
    });

    // 说明：downloaded_shared 仅用于进度上报的近实时采样，对 UI 来说允许“最终一致”，
    // 因此这里使用 Relaxed 内存序即可，避免在热路径上引入不必要的全序栅栏。

    // 流式下载
    let mut stream = response.bytes_stream();
    let mut downloaded: u64 = 0;
    let mut download_err: Option<String> = None;

    let mut speed_window = tokio::time::Instant::now();
    let mut window_bytes = 0u64;
    loop {
        let next = tokio::select! {
            _ = download_cancelled(session_id) => {
                download_err = Some("下载已取消".into());
                break;
            }
            chunk = stream.next() => chunk
        };
        let Some(chunk) = next else { break };
        if DOWNLOAD_CANCELLED.load(Ordering::SeqCst)
            || CURRENT_DOWNLOAD_SESSION.load(Ordering::SeqCst) != session_id
        {
            info!("download_file cancelled (session {})", session_id);
            download_err = Some("下载已取消".to_string());
            break;
        }

        let chunk = match chunk {
            Ok(c) => c,
            Err(e) => {
                download_err = Some(format!("下载数据失败: {}", e.without_url()));
                break;
            }
        };

        let len = chunk.len() as u64;
        if write_tx.send(chunk).await.is_err() {
            download_err = Some("磁盘写入线程异常退出".to_string());
            break;
        }
        downloaded += len;
        downloaded_shared.store(downloaded, Ordering::Relaxed);
        if try_next_if_slow && total > 1024 * 1024 && speed_window.elapsed().as_secs() >= 15 {
            let speed = (downloaded - window_bytes) / speed_window.elapsed().as_secs().max(1);
            let remaining_seconds = total.saturating_sub(downloaded) as f64 / speed.max(1) as f64;
            let faster = next_source_speed.is_some_and(|next| {
                next as f64 > speed as f64 * 1.5
                    && 6.0 + total as f64 / (next.max(1) as f64) < remaining_seconds * 0.75
            });
            // Switching restarts the file. Include that cost and leave nearly
            // completed downloads alone; unknown backups retain the old stall rule.
            let stalled = next_source_speed.is_none()
                && speed < 8 * 1024
                && downloaded < total / 4
                && speed_window.elapsed().as_secs() >= 30;
            if remaining_seconds > 15.0 && (faster || stalled) {
                download_err = Some("备用线路预计更快，切换下载线路".into());
                break;
            }
            if next_source_speed.is_some() || speed_window.elapsed().as_secs() >= 30 {
                speed_window = tokio::time::Instant::now();
                window_bytes = downloaded;
            }
        }
    }

    // 最后再检查一次取消标志
    if download_err.is_none()
        && (DOWNLOAD_CANCELLED.load(Ordering::SeqCst)
            || CURRENT_DOWNLOAD_SESSION.load(Ordering::SeqCst) != session_id)
    {
        info!(
            "download_file cancelled before finalization (session {})",
            session_id
        );
        download_err = Some("下载已取消".to_string());
    }

    // 关闭发送端，通知写入线程所有数据已发送完毕
    drop(write_tx);

    // 等待写入线程完成，确保文件句柄关闭后再进行重命名等后续操作
    let write_thread_result = write_handle
        .await
        .map_err(|e| format!("写入任务异常: {}", e))?;

    if let Some(err) = download_err {
        // 写入线程通常持有更具体的 I/O 错误信息（如磁盘满），优先返回
        if let Err(write_err) = write_thread_result {
            return Err(write_err);
        }
        return Err(err);
    }
    write_thread_result?;

    if total > 0 && downloaded != total {
        return Err(format!("下载大小不符: 预期 {total}，实际 {downloaded}"));
    }
    if let Some(expected) = expected {
        let path = temp_path.clone();
        let actual = tokio::task::spawn_blocking(move || -> Result<String, String> {
            use sha2::{Digest, Sha256};
            use std::io::Read;
            let mut file =
                std::fs::File::open(path).map_err(|e| format!("无法创建校验读取: {e}"))?;
            let mut hasher = Sha256::new();
            let mut buffer = vec![0u8; 512 * 1024];
            loop {
                let read = file
                    .read(&mut buffer)
                    .map_err(|e| format!("磁盘读取失败: {e}"))?;
                if read == 0 {
                    break;
                }
                hasher.update(&buffer[..read]);
            }
            Ok(format!("{:x}", hasher.finalize()))
        })
        .await
        .map_err(|e| format!("磁盘校验任务失败: {e}"))??;
        if actual != expected.sha256 {
            return Err("下载包 SHA-256 不符".into());
        }
        info!("[下载] SHA-256 校验通过");
    }
    if is_download_cancelled(session_id) {
        return Err("下载已取消".into());
    }

    // 发送最终进度
    events.emit(CoreEvent::DownloadProgress(DownloadProgressEvent {
        session_id,
        source_name,
        downloaded_size: downloaded,
        total_size: if total > 0 { total } else { downloaded },
        speed: 0,
        progress: 100.0,
    }));

    // 将可能存在的旧文件移动到 old 文件夹
    if actual_save_path_obj.exists() {
        let _ = move_to_old_folder(actual_save_path_obj);
    }

    // 重命名临时文件（使用异步版本避免阻塞 runtime 线程）
    tokio::fs::rename(&temp_path, &actual_save_path)
        .await
        .map_err(|e| format!("重命名文件失败: {}", e))?;
    temp_guard.disarm();

    info!(
        "download_file completed: {} bytes -> {} (session {})",
        downloaded, actual_save_path, session_id
    );

    // 显式 drop progress_guard 以停止进度上报任务
    drop(progress_guard);

    Ok(DownloadResult {
        session_id,
        actual_save_path,
        detected_filename,
    })
}

/// 取消下载
pub fn cancel_download(save_path: String) -> Result<(), String> {
    info!("cancel_download called for: {}", save_path);

    // 设置取消标志，让下载循环退出
    DOWNLOAD_CANCELLED.store(true, Ordering::SeqCst);

    // 同时尝试删除临时文件（如果已经创建）
    let temp_path = format!("{}.downloading", save_path);
    let path = std::path::Path::new(&temp_path);

    if path.exists() {
        if let Err(e) = std::fs::remove_file(path) {
            // 文件可能正在被写入，记录警告但不报错
            warn!("cancel_download: failed to remove {}: {}", temp_path, e);
        } else {
            info!("cancel_download: removed {}", temp_path);
        }
    }

    Ok(())
}

/// 从 HTTP 响应中提取文件名
///
/// 优先级：
/// 1. Content-Disposition header 中的 filename
/// 2. 最终 URL（重定向后）的路径部分
fn extract_filename_from_response(response: &reqwest::Response) -> Option<String> {
    // 1. 尝试从 Content-Disposition header 提取
    if let Some(cd) = response.headers().get("content-disposition") {
        if let Ok(cd_str) = cd.to_str() {
            if let Some(filename) = parse_content_disposition(cd_str) {
                if let Some(safe) = sanitize_filename(&filename) {
                    return Some(safe);
                }
            }
        }
    }

    // 2. 尝试从最终 URL 提取（重定向后的 URL）
    let final_url = response.url();
    let path = final_url.path();

    // 获取路径的最后一部分
    if let Some(last_segment) = path.rsplit('/').next() {
        if !last_segment.is_empty() {
            // URL 解码
            if let Ok(decoded) = urlencoding::decode(last_segment) {
                let filename = decoded.to_string();
                // 确保有扩展名，并清理文件名
                if filename.contains('.') {
                    if let Some(safe) = sanitize_filename(&filename) {
                        return Some(safe);
                    }
                }
            }
        }
    }

    None
}

/// 清理文件名，防止目录遍历攻击
///
/// - 移除路径分隔符（/ 和 \）
/// - 移除 .. 片段
/// - 只保留文件名部分
fn sanitize_filename(filename: &str) -> Option<String> {
    // 获取最后一个路径分隔符后的部分（处理 path/to/file.exe 或 path\to\file.exe）
    let name = filename
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(filename);

    // 过滤掉 .. 和空文件名
    if name.is_empty() || name == "." || name == ".." || name.starts_with("..") {
        return None;
    }

    // 确保有扩展名
    if !name.contains('.') {
        return None;
    }

    Some(name.to_string())
}

/// 解析 Content-Disposition header 提取文件名（大小写不敏感）
///
/// 支持格式：
/// - attachment; filename="example.exe"
/// - attachment; filename=example.exe
/// - attachment; filename*=UTF-8''%E4%B8%AD%E6%96%87.exe
/// - Attachment; Filename="example.exe" (大小写变体)
fn parse_content_disposition(header: &str) -> Option<String> {
    let header_lower = header.to_lowercase();

    // 首先尝试 filename*=（RFC 5987 编码，优先级更高）
    if let Some(start) = header_lower.find("filename*=") {
        let rest = &header[start + 10..];
        // 格式: UTF-8''encoded_filename 或 utf-8''encoded_filename
        if let Some(quote_pos) = rest.find("''") {
            let encoded = rest[quote_pos + 2..].split(';').next().unwrap_or("").trim();
            if let Ok(decoded) = urlencoding::decode(encoded) {
                let filename = decoded.trim_matches('"').to_string();
                if !filename.is_empty() {
                    return Some(filename);
                }
            }
        }
    }

    // 然后尝试普通的 filename=（但要确保不是 filename*=）
    // 查找 "filename=" 但排除 "filename*="
    let mut search_start = 0;
    while let Some(pos) = header_lower[search_start..].find("filename=") {
        let absolute_pos = search_start + pos;
        // 检查是否是 filename*=（前一个字符是 *）
        if absolute_pos > 0 && header.as_bytes().get(absolute_pos - 1) == Some(&b'*') {
            search_start = absolute_pos + 9;
            continue;
        }

        let rest = &header[absolute_pos + 9..];
        let filename = rest
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .trim_matches('"')
            .to_string();
        if !filename.is_empty() {
            return Some(filename);
        }
        break;
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_windows_proxy_server_formats() {
        assert_eq!(
            parse_windows_proxy_server("127.0.0.1:7890", "https").as_deref(),
            Some("http://127.0.0.1:7890")
        );
        assert_eq!(
            parse_windows_proxy_server(
                "http=127.0.0.1:7890;https=127.0.0.1:7891;ftp=127.0.0.1:7892",
                "https"
            )
            .as_deref(),
            Some("http://127.0.0.1:7891")
        );
        assert_eq!(
            parse_windows_proxy_server("http=127.0.0.1:7890;socks=127.0.0.1:10808", "https")
                .as_deref(),
            Some("http://127.0.0.1:7890")
        );
        assert_eq!(
            parse_windows_proxy_server("socks=127.0.0.1:10808", "https").as_deref(),
            Some("socks5h://127.0.0.1:10808")
        );
        assert_eq!(
            parse_windows_proxy_server("socks5://127.0.0.1:10808", "https").as_deref(),
            Some("socks5h://127.0.0.1:10808")
        );
        assert_eq!(parse_windows_proxy_server("   ", "https"), None);
    }

    #[test]
    fn matches_windows_proxy_override_and_no_proxy_rules() {
        let override_list = "localhost;127.*;10.*;192.168.*;*.cn;<local>";
        assert!(host_matches_proxy_override("localhost", override_list));
        assert!(host_matches_proxy_override("127.0.0.1", override_list));
        assert!(host_matches_proxy_override("intranet", override_list));
        assert!(host_matches_proxy_override(
            "mirror.example.cn",
            override_list
        ));
        assert!(!host_matches_proxy_override(
            "api.github.com",
            override_list
        ));
        assert!(!host_matches_proxy_override("github.com", override_list));

        assert!(host_matches_no_proxy("api.github.com", "github.com"));
        assert!(host_matches_no_proxy("api.github.com", ".github.com"));
        assert!(host_matches_no_proxy("api.github.com", "*"));
        assert!(!host_matches_no_proxy("mygithub.com", "github.com"));
    }

    #[test]
    fn local_targets_skip_all_proxy_sources() {
        for url in ["http://localhost:8080", "http://127.0.0.1:8080"] {
            assert_eq!(detect_system_proxy_for_url(url), None, "{url}");
        }
    }

    #[test]
    fn describe_proxy_hides_credentials() {
        assert_eq!(
            describe_proxy("http://alice:secret@127.0.0.1:7890"),
            "http://127.0.0.1:7890"
        );
        assert_eq!(
            describe_proxy("socks5h://127.0.0.1:10808"),
            "socks5h://127.0.0.1:10808"
        );
    }

    #[test]
    fn direct_error_keeps_highest_priority_reason() {
        let mut slot = None;
        remember_direct_error(
            &mut slot,
            &GitHubFetchError::Network {
                message: "direct failed".to_string(),
            },
        );
        remember_direct_error(&mut slot, &GitHubFetchError::RateLimited { reset_at: None });
        assert!(matches!(slot, Some(GitHubFetchError::RateLimited { .. })));

        remember_direct_error(
            &mut slot,
            &GitHubFetchError::Unauthorized {
                message: "bad token".to_string(),
            },
        );
        assert!(matches!(slot, Some(GitHubFetchError::RateLimited { .. })));
    }
}
