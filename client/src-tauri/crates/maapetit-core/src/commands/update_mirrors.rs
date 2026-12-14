//! Shared update mirror configuration and release checksums.
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use serde::Deserialize;

use super::types::{GitHubAsset, GitHubRelease};

#[derive(Deserialize)]
pub struct MirrorConfig {
    pub repository: String,
    #[serde(default)]
    pub github_proxies: Vec<String>,
    pub sourceforge_project: Option<String>,
}

pub static CONFIG: LazyLock<MirrorConfig> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../../../../build/update-mirrors.json"))
        .expect("invalid update mirror configuration")
});

#[derive(Clone)]
pub struct AssetIntegrity {
    pub size: u64,
    pub sha256: String,
}

static INTEGRITY: LazyLock<Mutex<HashMap<String, AssetIntegrity>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub fn remember(releases: &[GitHubRelease]) {
    let mut cache = INTEGRITY.lock().unwrap_or_else(|e| e.into_inner());
    for release in releases.iter().filter(|release| !release.draft) {
        for asset in &release.assets {
            if let Some(hash) = asset
                .digest
                .as_deref()
                .and_then(|s| s.strip_prefix("sha256:"))
            {
                if hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
                    let sha256 = hash.to_ascii_lowercase();
                    cache
                        .entry(asset.browser_download_url.clone())
                        .and_modify(|existing| {
                            if asset.size > 0 || existing.sha256 != sha256 {
                                existing.size = asset.size;
                                existing.sha256 = sha256.clone();
                            }
                        })
                        .or_insert(AssetIntegrity {
                            size: asset.size,
                            sha256,
                        });
                }
            }
        }
    }
}

pub fn integrity(url: &str) -> Option<AssetIntegrity> {
    INTEGRITY
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(url)
        .cloned()
}

fn push_valid_base(raw: &str, out: &mut Vec<String>) {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return;
    }
    let Ok(parsed) = reqwest::Url::parse(trimmed) else {
        return;
    };
    if !matches!(parsed.scheme(), "https" | "http")
        || parsed.host_str().is_none()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return;
    }
    if !out.iter().any(|existing| existing == trimmed) {
        out.push(trimmed.to_string());
    }
}

fn collect_custom_bases(custom_mirrors: Option<&[String]>) -> Vec<String> {
    let mut bases = Vec::new();
    if let Some(custom) = custom_mirrors {
        for base in custom {
            push_valid_base(base, &mut bases);
        }
    }
    bases
}

fn collect_proxy_bases(custom_mirrors: Option<&[String]>) -> Vec<String> {
    let mut bases = Vec::new();
    for base in &CONFIG.github_proxies {
        push_valid_base(base, &mut bases);
    }
    if let Some(custom) = custom_mirrors {
        for base in custom {
            push_valid_base(base, &mut bases);
        }
    }
    bases
}

pub fn custom_metadata_mirrors(api_url: &str, custom_mirrors: Option<&[String]>) -> Vec<String> {
    collect_custom_bases(custom_mirrors)
        .into_iter()
        .map(|base| format!("{base}/{api_url}"))
        .collect()
}

pub fn metadata_mirrors(api_url: &str, custom_mirrors: Option<&[String]>) -> Vec<String> {
    let mut urls: Vec<_> = collect_proxy_bases(custom_mirrors)
        .into_iter()
        .map(|base| format!("{base}/{api_url}"))
        .collect();
    if let Some(project) = &CONFIG.sourceforge_project {
        urls.push(format!(
            "https://downloads.sourceforge.net/project/{project}/releases.json"
        ));
    }
    urls
}

/// Only published assets of this repository may be sent to public mirrors.
pub fn release_asset(url: &str) -> Option<(String, String)> {
    let parsed = reqwest::Url::parse(url).ok()?;
    if parsed.scheme() != "https"
        || parsed.host_str() != Some("github.com")
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }
    let prefix = format!("/{}/releases/download/", CONFIG.repository);
    let tail = parsed.path().strip_prefix(&prefix)?;
    let (tag, filename) = tail.split_once('/')?;
    if !tag.starts_with('v')
        || !filename.starts_with("MaaPetit-")
        || filename.contains('/')
        || ![tag, filename].iter().all(|s| {
            s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
        })
    {
        return None;
    }
    Some((tag.into(), filename.into()))
}

pub fn custom_download_mirrors(url: &str, custom_mirrors: Option<&[String]>) -> Vec<String> {
    if release_asset(url).is_none() {
        return Vec::new();
    }
    collect_custom_bases(custom_mirrors)
        .into_iter()
        .map(|base| format!("{base}/{url}"))
        .collect()
}

pub fn download_mirrors(url: &str, custom_mirrors: Option<&[String]>) -> Vec<String> {
    let Some((tag, filename)) = release_asset(url) else {
        return Vec::new();
    };
    let mut urls: Vec<_> = collect_proxy_bases(custom_mirrors)
        .into_iter()
        .map(|base| format!("{base}/{url}"))
        .collect();
    if let Some(project) = &CONFIG.sourceforge_project {
        urls.push(format!(
            "https://downloads.sourceforge.net/project/{project}/{tag}/{filename}"
        ));
    }
    urls
}

pub fn has_sourceforge_backup() -> bool {
    CONFIG.sourceforge_project.is_some()
}

pub fn sha256sums_url(owner: &str, repo: &str, tag: &str) -> Option<String> {
    if !is_safe_release_segment(tag) || !tag.starts_with('v') {
        return None;
    }
    Some(format!(
        "https://github.com/{owner}/{repo}/releases/download/{tag}/MaaPetit-{tag}-SHA256SUMS.txt"
    ))
}

fn is_safe_release_segment(value: &str) -> bool {
    !value.is_empty()
        && !value.contains("..")
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
}

/// Build a synthetic `GitHubRelease` from a published `MaaPetit-{tag}-SHA256SUMS.txt` file
/// so updates continue working with full SHA-256 verification even when `api.github.com`
/// is rate-limited (HTTP 403) or unavailable.
pub fn parse_sha256sums_release(
    owner: &str,
    repo: &str,
    tag: &str,
    content: &str,
) -> Option<GitHubRelease> {
    if !is_safe_release_segment(tag) || !tag.starts_with('v') {
        return None;
    }
    let mut assets = Vec::new();
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let Some((hash, rest)) = line.split_once(char::is_whitespace) else {
            continue;
        };
        let filename = rest.trim().trim_start_matches('*');
        if hash.len() != 64
            || !hash.bytes().all(|b| b.is_ascii_hexdigit())
            || !filename.starts_with("MaaPetit-")
            || !is_safe_release_segment(filename)
            || filename.ends_with("-SHA256SUMS.txt")
        {
            continue;
        }
        assets.push(GitHubAsset {
            name: filename.to_string(),
            browser_download_url: format!(
                "https://github.com/{owner}/{repo}/releases/download/{tag}/{filename}"
            ),
            size: 0,
            digest: Some(format!("sha256:{}", hash.to_ascii_lowercase())),
        });
    }
    if assets.is_empty() {
        return None;
    }
    Some(GitHubRelease {
        tag_name: tag.to_string(),
        name: format!("MaaPetit {tag}"),
        body: None,
        prerelease: tag.contains('-'),
        draft: false,
        assets,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_sha256sums_into_verified_release_assets() {
        let sample = "\
b45533e931f80f633a7b4e07b6b6cec1407781bf854df9098782414f63a68224  MaaPetit-v0.1.16-from-v0.1.15.patch.zip
4ff7eb6150637a2c3b73986f9d5159cb99800bca5b5efd03a18ad1d15e1f1f0a  MaaPetit-v0.1.16-win-x86_64.zip
badhash  MaaPetit-v0.1.16-bad.zip
4ff7eb6150637a2c3b73986f9d5159cb99800bca5b5efd03a18ad1d15e1f1f0a  ../evil.zip
";
        let release = parse_sha256sums_release("architect9331", "MaaPetit", "v0.1.16", sample)
            .expect("should parse valid entries");
        assert_eq!(release.tag_name, "v0.1.16");
        assert!(!release.prerelease);
        assert_eq!(release.assets.len(), 2);
        assert_eq!(
            release.assets[0].name,
            "MaaPetit-v0.1.16-from-v0.1.15.patch.zip"
        );
        assert_eq!(
            release.assets[1].browser_download_url,
            "https://github.com/architect9331/MaaPetit/releases/download/v0.1.16/MaaPetit-v0.1.16-win-x86_64.zip"
        );
        assert_eq!(
            release.assets[1].digest.as_deref(),
            Some("sha256:4ff7eb6150637a2c3b73986f9d5159cb99800bca5b5efd03a18ad1d15e1f1f0a")
        );
    }

    #[test]
    fn marks_beta_tag_as_prerelease() {
        let sample = "4ff7eb6150637a2c3b73986f9d5159cb99800bca5b5efd03a18ad1d15e1f1f0a  MaaPetit-v0.1.17-beta.1-win-x86_64.zip\n";
        let release =
            parse_sha256sums_release("architect9331", "MaaPetit", "v0.1.17-beta.1", sample)
                .expect("should parse beta tag");
        assert!(release.prerelease);
    }
}
