//! GitHub / Gitee Release 渠道适配。
//!
//! 只读取 Release 的正式附件（不碰源码 zip/tar.gz），并要求同名 `.sig` 存在。
//! 两个渠道产出的安装包文件名与签名完全一致，跨渠道切换下载后仍用同一把公钥验签。

use std::time::Duration;

use semver::Version;
use serde::Deserialize;

use crate::error::{AppError, AppResult};

pub const GITHUB_API_BASE: &str = "https://api.github.com";
pub const GITEE_API_BASE: &str = "https://gitee.com/api/v5";

pub const DEFAULT_GITHUB_REPO: &str = "Zhun-Xi/AI-Bulter";
pub const DEFAULT_GITEE_REPO: &str = "zhun-xi/ai-bulter";

pub const USER_AGENT: &str = "ai-bulter-updater";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackageKind {
    WindowsNsis,
    AndroidApk,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackageSpec {
    pub kind: PackageKind,
    /// 精确文件名，如 `AI-Bulter_0.2.0_x64-setup.exe`。
    pub exact_name: String,
    /// 精确名不存在时的降级后缀，如 `_x64-setup.exe`。
    pub fallback_suffix: String,
    pub arch_label: &'static str,
}

impl PackageSpec {
    pub fn current(version: &str) -> AppResult<Self> {
        let normalized = normalize_version(version)?;
        match std::env::consts::OS {
            "windows" => Ok(Self {
                kind: PackageKind::WindowsNsis,
                exact_name: format!("AI-Bulter_{normalized}_x64-setup.exe"),
                fallback_suffix: "_x64-setup.exe".to_string(),
                arch_label: "windows-x86_64",
            }),
            "android" => {
                let abi = if std::env::consts::ARCH == "x86_64" {
                    "x86_64"
                } else {
                    "arm64"
                };
                Ok(Self {
                    kind: PackageKind::AndroidApk,
                    exact_name: format!("AI-Bulter_{normalized}_{abi}.apk"),
                    fallback_suffix: format!("_{abi}.apk"),
                    arch_label: abi,
                })
            }
            other => Err(AppError::Update(format!(
                "当前平台 {other} 暂不支持应用内更新"
            ))),
        }
    }
}

#[derive(Debug, Clone)]
pub struct RawAsset {
    pub name: String,
    pub size: Option<u64>,
    pub url: String,
}

/// 一个渠道下一个可下载的正式版本（已匹配到当前平台安装包与 `.sig`）。
#[derive(Debug, Clone)]
pub struct ChannelRelease {
    pub channel: &'static str,
    pub version: Version,
    pub version_text: String,
    pub tag_name: String,
    pub title: String,
    pub notes: String,
    pub pub_date: Option<String>,
    pub release_url: String,
    pub asset_name: String,
    pub signature_name: String,
    pub size_bytes: Option<u64>,
    pub download_url: String,
    pub signature_url: String,
}

/// 把用户输入统一成 `owner/repo`。
/// 允许粘贴 `https://github.com/owner/repo(.git)` 或裸 `owner/repo`。
pub fn normalize_repo(raw: &str) -> AppResult<String> {
    let trimmed = raw.trim();
    let without_prefix = [
        "https://github.com/",
        "http://github.com/",
        "https://www.github.com/",
        "https://gitee.com/",
        "http://gitee.com/",
    ]
    .iter()
    .find_map(|prefix| trimmed.strip_prefix(prefix))
    .unwrap_or(trimmed);
    let trimmed_slashes = without_prefix.trim_matches('/');
    let clean = trimmed_slashes.strip_suffix(".git").unwrap_or(trimmed_slashes);
    let parts: Vec<&str> = clean.split('/').collect();
    if parts.len() != 2 || parts.iter().any(|part| !is_valid_repo_segment(part)) {
        return Err(AppError::InvalidInput(format!(
            "仓库格式应为 owner/repo（如 {DEFAULT_GITHUB_REPO}），当前为「{raw}」"
        )));
    }
    Ok(format!("{}/{}", parts[0], parts[1]))
}

fn is_valid_repo_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment.len() <= 100
        && segment
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | '-'))
}

pub fn normalize_version(tag: &str) -> AppResult<String> {
    let stripped = tag.trim().trim_start_matches(['v', 'V']);
    let parsed = Version::parse(stripped)
        .map_err(|_| AppError::Update(format!("版本号「{tag}」不是合法的语义化版本")))?;
    Ok(parsed.to_string())
}

pub fn build_http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::limited(5))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

/// 校验最终交给下载器的 URL：必须 HTTPS，且属于 GitHub / Gitee 域名。
pub fn validate_download_url(url: &str) -> AppResult<String> {
    let parsed = reqwest::Url::parse(url)
        .map_err(|err| AppError::Update(format!("下载地址无效: {err}")))?;
    if parsed.scheme() != "https" {
        return Err(AppError::Update("下载地址必须使用 HTTPS".to_string()));
    }
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    let allowed = host == "github.com"
        || host == "gitee.com"
        || host == "githubusercontent.com"
        || host.ends_with(".githubusercontent.com");
    if !allowed {
        return Err(AppError::Update(format!("不允许的下载域名: {host}")));
    }
    Ok(parsed.to_string())
}

/// 从同一 Release 的附件列表中挑出当前平台安装包与对应 `.sig`。
/// 没有 `.sig` 的一律视为不可用，绝不返回「只下包不验签」的结果。
pub fn match_release_assets(
    spec: &PackageSpec,
    assets: &[RawAsset],
) -> Option<(RawAsset, RawAsset)> {
    let is_installer = |name: &str| -> bool {
        if name.ends_with(".sig") {
            return false;
        }
        let lower = name.to_ascii_lowercase();
        if lower.contains("debug") || lower.contains("unsigned") {
            return false;
        }
        true
    };

    let package = assets
        .iter()
        .find(|asset| asset.name == spec.exact_name)
        .or_else(|| {
            assets.iter().find(|asset| {
                is_installer(&asset.name) && asset.name.ends_with(&spec.fallback_suffix)
            })
        })?;

    let expected_sig = format!("{}.sig", package.name);
    let signature = assets.iter().find(|asset| asset.name == expected_sig)?;

    Some((package.clone(), signature.clone()))
}

fn normalize_https_url(url: &str) -> String {
    if let Some(rest) = url.strip_prefix("http://gitee.com/") {
        format!("https://gitee.com/{rest}")
    } else if let Some(rest) = url.strip_prefix("http://github.com/") {
        format!("https://github.com/{rest}")
    } else {
        url.to_string()
    }
}

fn parse_semver_tag(tag: &str) -> Option<Version> {
    Version::parse(tag.trim().trim_start_matches(['v', 'V'])).ok()
}

#[derive(Debug, Deserialize)]
struct GitHubAsset {
    name: String,
    #[serde(default)]
    size: Option<u64>,
    browser_download_url: String,
}

#[derive(Debug, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    html_url: String,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<GitHubAsset>,
}

fn build_candidate(
    channel: &'static str,
    tag_name: String,
    title: Option<String>,
    notes: Option<String>,
    pub_date: Option<String>,
    release_url: String,
    assets: Vec<RawAsset>,
) -> Option<ChannelRelease> {
    let version = parse_semver_tag(&tag_name)?;
    let spec = PackageSpec::current(&version.to_string()).ok()?;
    let (package, signature) = match_release_assets(&spec, &assets)?;
    let download_url = validate_download_url(&package.url).ok()?;
    let signature_url = validate_download_url(&signature.url).ok()?;
    let clean_version = version.to_string();
    Some(ChannelRelease {
        channel,
        version,
        version_text: clean_version.clone(),
        release_url,
        title: title
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| format!("AI-Bulter {clean_version}")),
        notes: notes.unwrap_or_default(),
        pub_date,
        tag_name,
        asset_name: package.name,
        signature_name: signature.name,
        size_bytes: package.size,
        download_url,
        signature_url,
    })
}

pub async fn fetch_github(client: &reqwest::Client, repo: &str) -> AppResult<ChannelRelease> {
    let url = format!("{GITHUB_API_BASE}/repos/{repo}/releases/latest");
    let response = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .send()
        .await
        .map_err(|err| AppError::Update(format!("GitHub 连接失败: {err}")))?;

    let status = response.status();
    if status.as_u16() == 404 {
        return Err(AppError::Update(
            "GitHub 上还没有正式 Release（或仓库尚未公开）".to_string(),
        ));
    }
    if status.as_u16() == 403 || status.as_u16() == 429 {
        return Err(AppError::Update(
            "GitHub API 访问频率受限，请稍后重试或切换 Gitee 源".to_string(),
        ));
    }
    if !status.is_success() {
        return Err(AppError::Update(format!("GitHub 返回 HTTP {status}")));
    }

    let release: GitHubRelease = response
        .json()
        .await
        .map_err(|err| AppError::Update(format!("GitHub Release 解析失败: {err}")))?;
    if release.draft || release.prerelease {
        return Err(AppError::Update("GitHub 最新版本仍为预发布版本".to_string()));
    }
    let assets = release
        .assets
        .into_iter()
        .map(|asset| RawAsset {
            name: asset.name,
            size: asset.size,
            url: normalize_https_url(&asset.browser_download_url),
        })
        .collect();
    let tag_for_error = release.tag_name.clone();
    build_candidate(
        "github",
        release.tag_name,
        release.name,
        release.body,
        release.published_at,
        release.html_url,
        assets,
    )
    .ok_or_else(|| {
        AppError::Update(format!(
            "GitHub Release {tag_for_error} 中没有适配当前平台的安装包与签名文件"
        ))
    })
}

#[derive(Debug, Deserialize)]
struct GiteeAsset {
    name: String,
    #[serde(default)]
    size: Option<u64>,
    #[serde(default)]
    browser_download_url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GiteeRelease {
    id: i64,
    tag_name: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    created_at: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<GiteeAsset>,
}

fn gitee_fallback_download_url(repo: &str, tag: &str, file_name: &str) -> String {
    format!("https://gitee.com/{repo}/releases/download/{tag}/{file_name}")
}

pub async fn fetch_gitee(client: &reqwest::Client, repo: &str) -> AppResult<ChannelRelease> {
    // 用列表接口而非 /releases/latest：Gitee 的 latest 可能返回预发布版本，且列表接口方便挑最新 SemVer。
    let list_url = format!("{GITEE_API_BASE}/repos/{repo}/releases?direction=desc&per_page=20");
    let response = client
        .get(&list_url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|err| AppError::Update(format!("Gitee 连接失败: {err}")))?;

    let status = response.status();
    if status.as_u16() == 404 {
        return Err(AppError::Update(
            "Gitee 仓库不存在或未公开，请检查更新源设置中的 Gitee 仓库名".to_string(),
        ));
    }
    if status.as_u16() == 403 || status.as_u16() == 429 {
        return Err(AppError::Update("Gitee API 访问频率受限，请稍后重试".to_string()));
    }
    if !status.is_success() {
        return Err(AppError::Update(format!("Gitee 返回 HTTP {status}")));
    }

    let mut releases: Vec<GiteeRelease> = response
        .json()
        .await
        .map_err(|err| AppError::Update(format!("Gitee Release 解析失败: {err}")))?;

    let mut candidates: Vec<(Version, GiteeRelease)> = releases
        .drain(..)
        .filter(|release| !release.prerelease && !release.draft)
        .filter_map(|release| parse_semver_tag(&release.tag_name).map(|v| (v, release)))
        .collect();
    candidates.sort_by(|a, b| b.0.cmp(&a.0));
    let Some((_, release)) = candidates.into_iter().next() else {
        return Err(AppError::Update(
            "Gitee 上还没有正式 Release（请确认仓库已发布正式版）".to_string(),
        ));
    };

    // 优先读 attach_files：这里只有用户上传的附件，不会混入源码 zip/tar.gz。
    let attach_url = format!(
        "{GITEE_API_BASE}/repos/{repo}/releases/{}/attach_files?per_page=100",
        release.id
    );
    let uploaded = client
        .get(&attach_url)
        .header("Accept", "application/json")
        .send()
        .await
        .ok();
    let mut assets: Vec<RawAsset> = Vec::new();
    if let Some(resp) = uploaded {
        if resp.status().is_success() {
            if let Ok(files) = resp.json::<Vec<GiteeAsset>>().await {
                for file in files {
                    let url = file.browser_download_url.unwrap_or_else(|| {
                        gitee_fallback_download_url(repo, &release.tag_name, &file.name)
                    });
                    assets.push(RawAsset {
                        name: file.name,
                        size: file.size,
                        url: normalize_https_url(&url),
                    });
                }
            }
        }
    }

    // 兜底：从 release.assets 里筛出安装包/签名（排除源码归档包）。
    if assets.is_empty() {
        for asset in release.assets {
            if asset.name.ends_with(".zip") || asset.name.ends_with(".tar.gz") {
                continue;
            }
            let url = asset
                .browser_download_url
                .unwrap_or_else(|| {
                    gitee_fallback_download_url(repo, &release.tag_name, &asset.name)
                });
            assets.push(RawAsset {
                name: asset.name,
                size: asset.size,
                url: normalize_https_url(&url),
            });
        }
    }

    let tag_name = release.tag_name.clone();
    let release_url = release
        .html_url
        .filter(|url| !url.trim().is_empty())
        .unwrap_or_else(|| format!("https://gitee.com/{repo}/releases/tag/{tag_name}"));
    let pub_date = release
        .published_at
        .or(release.created_at)
        .map(|value| normalize_gitee_datetime(&value));
    let tag_for_error = tag_name.clone();

    build_candidate(
        "gitee",
        tag_name,
        release.name,
        release.body,
        pub_date,
        release_url,
        assets,
    )
    .ok_or_else(|| {
        AppError::Update(format!(
            "Gitee Release {tag_for_error} 中没有适配当前平台的安装包与签名文件"
        ))
    })
}

fn normalize_gitee_datetime(value: &str) -> String {
    if value.contains('T') {
        return value.to_string();
    }
    // Gitee 常返回 `2026-01-01 12:00:00`，转成 RFC3339 供 Tauri OffsetDateTime 解析。
    let replaced = value.trim().replacen(' ', "T", 1);
    if replaced.ends_with('Z') || replaced.len() > 19 {
        replaced
    } else {
        format!("{replaced}Z")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalize_repo_accepts_urls_and_rejects_bad_shapes() {
        assert_eq!(
            normalize_repo(" https://github.com/Zhun-Xi/AI-Bulter.git ").unwrap(),
            "Zhun-Xi/AI-Bulter"
        );
        assert_eq!(
            normalize_repo("zhun-xi/ai-bulter/").unwrap(),
            "zhun-xi/ai-bulter"
        );
        assert!(normalize_repo("only-owner").is_err());
        assert!(normalize_repo("a/b/c").is_err());
        assert!(normalize_repo("a/b?x=1").is_err());
        assert!(normalize_repo("").is_err());
    }

    #[test]
    fn assets_matching_requires_sig_and_skips_debug() {
        let spec = PackageSpec {
            kind: PackageKind::AndroidApk,
            exact_name: "AI-Bulter_0.2.0_arm64.apk".into(),
            fallback_suffix: "_arm64.apk".into(),
            arch_label: "arm64",
        };
        let assets = vec![
            RawAsset {
                name: "AI-Bulter_0.2.0_arm64.apk".into(),
                size: Some(10),
                url: "https://gitee.com/a/b/releases/download/v0.2.0/AI-Bulter_0.2.0_arm64.apk".into(),
            },
            RawAsset {
                name: "AI-Bulter_0.2.0_arm64-debug.apk".into(),
                size: Some(10),
                url: "https://gitee.com/a/b/x".into(),
            },
            RawAsset {
                name: "ai-bulter-0.2.0.zip".into(),
                size: Some(10),
                url: "https://gitee.com/a/b/archive/refs/tags/v0.2.0.zip".into(),
            },
        ];
        assert!(match_release_assets(&spec, &assets).is_none());

        let mut with_sig = assets.clone();
        with_sig.push(RawAsset {
            name: "AI-Bulter_0.2.0_arm64.apk.sig".into(),
            size: Some(300),
            url: "https://gitee.com/a/b/sig".into(),
        });
        let (pkg, sig) = match_release_assets(&spec, &with_sig).unwrap();
        assert_eq!(pkg.name, "AI-Bulter_0.2.0_arm64.apk");
        assert_eq!(sig.name, "AI-Bulter_0.2.0_arm64.apk.sig");
    }

    #[test]
    fn github_payload_parses_assets() {
        let payload = json!({
            "tag_name": "v0.3.0",
            "name": "v0.3.0",
            "body": "更新说明",
            "draft": false,
            "prerelease": false,
            "html_url": "https://github.com/Zhun-Xi/AI-Bulter/releases/tag/v0.3.0",
            "published_at": "2026-01-01T12:00:00Z",
            "assets": [
                {
                    "name": "AI-Bulter_0.3.0_x64-setup.exe",
                    "size": 15700000u64,
                    "browser_download_url": "https://github.com/Zhun-Xi/AI-Bulter/releases/download/v0.3.0/AI-Bulter_0.3.0_x64-setup.exe"
                },
                {
                    "name": "AI-Bulter_0.3.0_x64-setup.exe.sig",
                    "size": 400,
                    "browser_download_url": "https://github.com/Zhun-Xi/AI-Bulter/releases/download/v0.3.0/AI-Bulter_0.3.0_x64-setup.exe.sig"
                }
            ]
        });
        let release: GitHubRelease = serde_json::from_value(payload).unwrap();
        assert!(!release.draft && !release.prerelease);
        let assets = release
            .assets
            .into_iter()
            .map(|a| RawAsset {
                name: a.name,
                size: a.size,
                url: a.browser_download_url,
            })
            .collect();
        let candidate = build_candidate(
            "github",
            release.tag_name,
            release.name,
            release.body,
            release.published_at,
            release.html_url,
            assets,
        );
        // 在非 Windows 主机跑单测时，PackageSpec::current 不会匹配 Windows 包。
        if cfg!(windows) {
            let candidate = candidate.expect("Windows 下应匹配到 x64-setup.exe");
            assert_eq!(candidate.version_text, "0.3.0");
            assert_eq!(candidate.channel, "github");
        } else {
            assert!(candidate.is_none() || !cfg!(target_os = "android"));
        }
    }

    #[test]
    fn github_asset_ignores_source_archives() {
        let spec = PackageSpec {
            kind: PackageKind::WindowsNsis,
            exact_name: "AI-Bulter_1.0.0_x64-setup.exe".into(),
            fallback_suffix: "_x64-setup.exe".into(),
            arch_label: "windows-x86_64",
        };
        let assets = vec![
            RawAsset {
                name: "AI-Bulter-1.0.0.zip".into(),
                size: None,
                url: "https://github.com/a/b/archive/refs/tags/v1.0.0.zip".into(),
            },
        ];
        assert!(match_release_assets(&spec, &assets).is_none());
    }
}
