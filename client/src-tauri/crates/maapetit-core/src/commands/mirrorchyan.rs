//! MirrorChyan 更新检查命令。
//!
//! CDK 只存在于系统凭据库：请求前由 Rust 临时读取，拼进查询参数后立即随请求结束，
//! 前端只拿到 `{ code, msg, data }`，不会接触完整 CDK，也不会把它写进日志。

use serde_json::Value;
use std::time::Duration;

use super::app_config::AppConfigState;
use super::credential::{self, CredentialKind};
use super::utils::build_user_agent;

const API_BASES: [&str; 2] = [
    "https://mirrorchyan.com/api/resources",
    "https://mirrorchyan.net/api/resources",
];

fn os_param() -> &'static str {
    match std::env::consts::OS {
        "windows" => "win",
        "macos" => "darwin",
        other => other,
    }
}

fn arch_param() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

/// 读取应用设置里的手动代理。MirrorChyan 请求与 GitHub 请求使用同一个代理配置；
/// 旧前端通过 `tauriFetch` 走该代理，迁移到 Rust 后不能丢失。
fn configured_proxy_url(state: &AppConfigState) -> Option<String> {
    state
        .config_snapshot()
        .ok()?
        .get("settings")
        .and_then(|settings| settings.get("proxy"))
        .and_then(|proxy| proxy.get("url"))
        .and_then(|url| url.as_str())
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .map(str::to_string)
}

/// 检查 MirrorChyan 更新的核心实现（不依赖 Tauri）。
///
/// 返回原始 `{ code, msg, data }`，由前端复用既有的版本比较与 7001-7005
/// 错误码展示逻辑（保持 PR #67 的 UI 语义不变）。
pub async fn check_mirrorchyan_update_impl(
    state: &AppConfigState,
    resource_id: String,
    current_version: String,
    channel: Option<String>,
    user_agent: Option<String>,
) -> Result<Value, String> {
    let resource_id = resource_id.trim();
    if resource_id.is_empty() {
        return Err("未配置 mirrorchyan_rid，无法检查更新".to_string());
    }

    // 未配置 CDK 时仍允许查询版本（只是拿不到下载链接），与旧行为一致；
    // 只有“配置过但凭据库不可用”才明确报错。
    let cdk = credential::get_credential_if_configured(state, CredentialKind::Cdk)?
        .filter(|value| !value.trim().is_empty());

    // 优先级：用户手动配置代理最高，直接使用。
    // 未配置手动代理时，参考 download.rs 的 Non-GitHub 下载模式：
    // 先直连（mirrorchyan.com 是国内域名，直连更快），
    // 直连全部失败且检测到系统代理（注册表/环境变量）时，再回退到系统代理。
    let configured_proxy = configured_proxy_url(state);
    let sys_proxy = if configured_proxy.is_none() {
        super::download::detect_system_proxy_for_url(API_BASES[0])
    } else {
        None
    };

    let attempts: Vec<Option<&str>> = match (configured_proxy.as_deref(), sys_proxy.as_deref()) {
        (Some(manual), _) => vec![Some(manual)],
        (None, Some(sys)) => vec![None, Some(sys)], // 先直连，失败再用系统代理
        (None, None) => vec![None],
    };

    let normalized_version = format!("v{}", current_version.trim_start_matches(['v', 'V']));
    let channel = channel.unwrap_or_else(|| "stable".to_string());
    let user_agent = user_agent.unwrap_or_else(build_user_agent);

    let mut last_api_response: Option<Value> = None;
    let mut last_error: Option<String> = None;

    for proxy_url in attempts {
        let client = super::download::build_http_client(
            proxy_url,
            Duration::from_secs(6),
            Duration::from_secs(10),
            None,
        )
        .map_err(|error| format!("创建 HTTP 客户端失败：{error}"))?;

        let label = match proxy_url {
            Some(p) => format!("带代理 {}", super::download::describe_proxy(p)),
            None => "直连".to_string(),
        };
        log::info!("[MirrorChyan] 使用 {label} 尝试更新检查");

        let mut all_failed_this_round = true;

        for api_base in API_BASES {
            let url = format!("{api_base}/{resource_id}/latest");
            let mut query: Vec<(&str, String)> = vec![
                ("current_version", normalized_version.clone()),
                ("user_agent", user_agent.clone()),
                ("channel", channel.clone()),
                ("os", os_param().to_string()),
                ("arch", arch_param().to_string()),
            ];
            if let Some(cdk) = cdk.as_deref() {
                query.push(("cdk", cdk.trim().to_string()));
            }

            let response = match client.get(&url).query(&query).send().await {
                Ok(response) => response,
                Err(error) => {
                    // 绝不把 URL 写进错误/日志：URL 里带有 CDK。
                    last_error = Some(format!(
                        "Mirror酱连接失败：{}",
                        error.without_url()
                    ));
                    log::warn!(
                        "[MirrorChyan] API 请求失败（{}）",
                        if url.contains("mirrorchyan.net") {
                            "备用站"
                        } else {
                            "主站"
                        }
                    );
                    continue;
                }
            };

            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            if !status.is_success() {
                last_error = Some(format!("Mirror酱返回 HTTP {}", status.as_u16()));
                continue;
            }

            match serde_json::from_str::<Value>(&body) {
                Ok(value) => {
                    if value.get("code").and_then(|code| code.as_i64()) == Some(0) {
                        return Ok(value);
                    }
                    // 业务错误仍保留响应体：前端需要 code/msg/data 展示 7001-7005。
                    last_api_response = Some(value);
                    all_failed_this_round = false;
                }
                Err(_) => {
                    last_error = Some("Mirror酱返回了无法解析的响应".to_string());
                }
            }
        }

        // 这一轮至少有一个站返回了有效业务响应（非全部连接失败），不再回退。
        if !all_failed_this_round {
            break;
        }
    }

    if let Some(value) = last_api_response {
        return Ok(value);
    }
    Err(last_error.unwrap_or_else(|| "Mirror酱连接失败或超时".to_string()))
}

#[cfg(test)]
mod tests {
    use super::{arch_param, os_param};

    #[test]
    fn platform_params_match_frontend_contract() {
        // 这两个值必须与 updateService.ts 的 os/arch 参数保持一致。
        assert!(matches!(os_param(), "win" | "darwin" | "linux"));
        assert!(matches!(arch_param(), "x64" | "arm64"));
    }
}
