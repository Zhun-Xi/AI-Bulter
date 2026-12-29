//! 应用内软件更新服务（Windows + Android）。
//!
//! - 渠道发现：自定义 GitHub / Gitee Release 适配器（见 `channels`），支持自动择优与跨镜像回退。
//! - 下载：流式写入 `.part`，30s 空闲超时、可取消、进度事件，完成后才改名为正式文件。
//! - 验签：Minisign 公钥内置在客户端与 `tauri.conf.json` 中，且强制校验签名内绑定的 `version:`。
//! - 安装：Windows 复用 `tauri-plugin-updater` 的验签与 NSIS 安装流程；Android 验签后交回前端调用系统安装器。

pub mod channels;

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Mutex as StdMutex;
use std::time::{Duration, Instant};

use base64::Engine as _;
use minisign_verify::{PublicKey, Signature};
use semver::Version;
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::store::db::Database;
use crate::store::settings_store;

pub const SETTINGS_KEY: &str = "update.settings";
pub const CACHE_KEY: &str = "update.cache";
pub const AUTO_CHECK_TTL_MS: i64 = 6 * 60 * 60 * 1000;
pub const CHECK_TIMEOUT_SECS: u64 = 20;
pub const DOWNLOAD_IDLE_TIMEOUT_SECS: u64 = 30;

/// 与 `tauri.conf.json` 中 `plugins.updater.pubkey` 保持一致的 base64 公钥。
/// 公钥可以公开，绝不能把 `~/.tauri/ai-bulter-updater.key` 私钥放进仓库。
pub const UPDATER_PUBKEY_B64: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDgxODMwOEM5NTREMkYzMDQKUldRRTg5SlV5UWlEZ2ZKSTYxT2lZd3BUaXVPSGZRRFN6c2ZpRjhTbzloSU5nSms1bmxycHY5V2UK";

const UPDATES_DIR_NAME: &str = "updates";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChannelSetting {
    Auto,
    Github,
    Gitee,
}

impl Default for ChannelSetting {
    fn default() -> Self {
        Self::Auto
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSettings {
    #[serde(default)]
    pub channel: ChannelSetting,
    /// 自动模式下，首选镜像下载失败时自动切换其它拥有同一版本 `.sig` 的镜像。
    #[serde(default = "default_true")]
    pub auto_fallback: bool,
    /// 启动时是否自动检查更新；默认关闭以遵守「不主动联网」的本地优先约定。
    #[serde(default)]
    pub auto_check: bool,
    #[serde(default = "default_github_repo")]
    pub github_repo: String,
    #[serde(default = "default_gitee_repo")]
    pub gitee_repo: String,
}

fn default_true() -> bool {
    true
}
fn default_github_repo() -> String {
    channels::DEFAULT_GITHUB_REPO.to_string()
}
fn default_gitee_repo() -> String {
    channels::DEFAULT_GITEE_REPO.to_string()
}

impl Default for UpdateSettings {
    fn default() -> Self {
        Self {
            channel: ChannelSetting::Auto,
            auto_fallback: true,
            auto_check: false,
            github_repo: default_github_repo(),
            gitee_repo: default_gitee_repo(),
        }
    }
}

impl UpdateSettings {
    pub fn normalized(mut self) -> AppResult<Self> {
        self.github_repo = channels::normalize_repo(&self.github_repo)?;
        self.gitee_repo = channels::normalize_repo(&self.gitee_repo)?;
        Ok(self)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceCandidateDto {
    pub channel: String,
    pub version: String,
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
    pub latency_ms: u64,
}

impl SourceCandidateDto {
    fn from_release(release: channels::ChannelRelease, latency_ms: u64) -> Self {
        Self {
            channel: release.channel.to_string(),
            version: release.version_text,
            tag_name: release.tag_name,
            title: release.title,
            notes: release.notes,
            pub_date: release.pub_date,
            release_url: release.release_url,
            asset_name: release.asset_name,
            signature_name: release.signature_name,
            size_bytes: release.size_bytes,
            download_url: release.download_url,
            signature_url: release.signature_url,
            latency_ms,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelStatusDto {
    pub channel: String,
    pub ok: bool,
    pub version: Option<String>,
    pub latency_ms: Option<u64>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub checked_at_ms: i64,
    pub from_cache: bool,
    pub has_update: bool,
    pub best_version: Option<String>,
    pub preferred_channel: Option<String>,
    pub candidates: Vec<SourceCandidateDto>,
    pub channel_statuses: Vec<ChannelStatusDto>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum UpdateEvent {
    #[serde(rename_all = "camelCase")]
    Started {
        version: String,
        channel: String,
        total_bytes: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Progress {
        version: String,
        channel: String,
        downloaded_bytes: u64,
        total_bytes: Option<u64>,
        percent: f64,
        bytes_per_sec: f64,
    },
    #[serde(rename_all = "camelCase")]
    Verifying {
        version: String,
        channel: String,
    },
    #[serde(rename_all = "camelCase")]
    Fallback {
        from_channel: String,
        to_channel: String,
        reason: String,
    },
    #[serde(rename_all = "camelCase")]
    Completed {
        version: String,
        channel: String,
        file_path: String,
        size_bytes: u64,
    },
    Cancelled,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallPreparation {
    /// `desktopInstaller`：桌面安装器已启动（Windows 上随后会退出当前进程）。
    /// `androidPackage`：APK 已验签就绪，路径有效，可交给系统安装器。
    pub mode: &'static str,
    pub version: String,
    pub file_path: String,
}

pub struct UpdateManager {
    data_dir: PathBuf,
    http_check: reqwest::Client,
    http_download: reqwest::Client,
    download_lock: tokio::sync::Mutex<()>,
    active_cancel: StdMutex<Option<CancellationToken>>,
}

impl UpdateManager {
    pub fn new(data_dir: PathBuf) -> Self {
        let http_download = reqwest::Client::builder()
            .user_agent(channels::USER_AGENT)
            .connect_timeout(Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::limited(8))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            data_dir,
            http_check: channels::build_http_client(),
            http_download,
            download_lock: tokio::sync::Mutex::new(()),
            active_cancel: StdMutex::new(None),
        }
    }

    pub fn updates_dir(&self) -> PathBuf {
        self.data_dir.join(UPDATES_DIR_NAME)
    }

    pub fn load_settings(&self, db: &Database) -> UpdateSettings {
        db.with_conn(|conn| settings_store::get_setting(conn, SETTINGS_KEY))
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str::<UpdateSettings>(&raw).ok())
            .unwrap_or_default()
    }

    pub fn save_settings(&self, db: &Database, settings: UpdateSettings) -> AppResult<UpdateSettings> {
        let normalized = settings.normalized()?;
        let json = serde_json::to_string(&normalized)
            .map_err(|err| AppError::Internal(format!("序列化更新设置失败: {err}")))?;
        db.with_conn(|conn| settings_store::set_setting(conn, SETTINGS_KEY, &json))?;
        Ok(normalized)
    }

    fn load_cached_result(&self, db: &Database) -> Option<UpdateCheckResult> {
        db.with_conn(|conn| settings_store::get_setting(conn, CACHE_KEY))
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str::<UpdateCheckResult>(&raw).ok())
    }

    fn save_cached_result(&self, db: &Database, result: &UpdateCheckResult) {
        if let Ok(json) = serde_json::to_string(result) {
            let _ = db.with_conn(|conn| settings_store::set_setting(conn, CACHE_KEY, &json));
        }
    }

    /// 查询更新。`force = false` 时遵循 `auto_check` 开关与 6 小时缓存 TTL（供启动自动检查用）。
    pub async fn check(
        &self,
        db: &Database,
        current_version: &str,
        force: bool,
    ) -> AppResult<UpdateCheckResult> {
        let settings = self.load_settings(db);
        let now = crate::session::now_millis();
        let cached = self.load_cached_result(db);

        if !force {
            if !settings.auto_check {
                return Ok(cached
                    .map(|mut value| {
                        value.from_cache = true;
                        value
                    })
                    .unwrap_or_else(|| empty_check_result(current_version, now, true)));
            }
            if let Some(cached) = &cached {
                if now - cached.checked_at_ms < AUTO_CHECK_TTL_MS {
                    let mut hit = cached.clone();
                    hit.from_cache = true;
                    return Ok(hit);
                }
            }
        }

        let wanted: Vec<(&'static str, String)> = match settings.channel {
            ChannelSetting::Auto => vec![
                ("github", settings.github_repo.clone()),
                ("gitee", settings.gitee_repo.clone()),
            ],
            ChannelSetting::Github => vec![("github", settings.github_repo.clone())],
            ChannelSetting::Gitee => vec![("gitee", settings.gitee_repo.clone())],
        };

        let http = self.http_check.clone();
        let fetches = wanted.into_iter().map(|(name, repo)| {
            let http = http.clone();
            async move {
                let started = Instant::now();
                let outcome = tokio::time::timeout(
                    Duration::from_secs(CHECK_TIMEOUT_SECS),
                    fetch_one_channel(&http, name, &repo),
                )
                .await;
                let latency_ms = started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
                (name, latency_ms, outcome)
            }
        });
        let results = futures_util::future::join_all(fetches).await;

        let mut candidates = Vec::new();
        let mut statuses = Vec::new();
        for (channel, latency_ms, outcome) in results {
            match outcome {
                Ok(Ok(release)) => {
                    let version_text = release.version_text.clone();
                    statuses.push(ChannelStatusDto {
                        channel: channel.to_string(),
                        ok: true,
                        version: Some(version_text),
                        latency_ms: Some(latency_ms),
                        message: None,
                    });
                    candidates.push(SourceCandidateDto::from_release(release, latency_ms));
                }
                Ok(Err(err)) => {
                    statuses.push(ChannelStatusDto {
                        channel: channel.to_string(),
                        ok: false,
                        version: None,
                        latency_ms: None,
                        message: Some(err.to_string()),
                    });
                }
                Err(_) => {
                    statuses.push(ChannelStatusDto {
                        channel: channel.to_string(),
                        ok: false,
                        version: None,
                        latency_ms: None,
                        message: Some(format!(
                            "查询超时（超过 {CHECK_TIMEOUT_SECS} 秒），可切换其它更新源"
                        )),
                    });
                }
            }
        }

        // 按版本从高到低排序；同版本按查询延迟从低到高排序 —— 这就是「自动择优」的首选顺序。
        candidates.sort_by(|a, b| {
            let va = Version::parse(&a.version).ok();
            let vb = Version::parse(&b.version).ok();
            match (va, vb) {
                (Some(va), Some(vb)) => vb.cmp(&va).then(a.latency_ms.cmp(&b.latency_ms)),
                _ => a.latency_ms.cmp(&b.latency_ms),
            }
        });

        let best_version = candidates.first().map(|item| item.version.clone());
        let preferred_channel = best_version.as_ref().and_then(|best| {
            candidates
                .iter()
                .find(|item| &item.version == best)
                .map(|item| item.channel.clone())
        });

        let current = Version::parse(current_version.trim_start_matches(['v', 'V']))
            .unwrap_or_else(|_| Version::new(0, 0, 0));
        let has_update = match &best_version {
            Some(version) => Version::parse(version)
                .map(|parsed| parsed > current)
                .unwrap_or(false),
            None => false,
        };

        let result = UpdateCheckResult {
            current_version: current_version.to_string(),
            checked_at_ms: now,
            from_cache: false,
            has_update,
            best_version,
            preferred_channel,
            candidates,
            channel_statuses: statuses,
        };
        self.save_cached_result(db, &result);
        Ok(result)
    }

    pub fn cancel_download(&self) {
        if let Ok(guard) = self.active_cancel.lock() {
            if let Some(token) = guard.as_ref() {
                token.cancel();
            }
        }
    }

    /// 下载指定版本（默认 `best_version`），在同版本多个镜像间按择优顺序回退，并完成 Minisign 验签。
    /// 只接受版本号：下载 URL 一律来自服务端缓存的候选列表，前端无法指定任意下载地址。
    pub async fn download(
        &self,
        db: &Database,
        version: Option<&str>,
        on_event: Channel<UpdateEvent>,
    ) -> AppResult<String> {
        let _guard = self.download_lock.try_lock().map_err(|_| {
            AppError::NotReady("已有正在进行的更新下载任务，请先取消或等待完成".to_string())
        })?;

        let settings = self.load_settings(db);
        let cached = self.load_cached_result(db)
            .ok_or_else(|| AppError::NotReady("请先检查更新，再下载安装包".to_string()))?;
        let target_version = version
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| channels::normalize_version(value))
            .transpose()?
            .or(cached.best_version)
            .ok_or_else(|| AppError::NotFound("未找到可下载的版本，请先检查更新".to_string()))?;

        let current = Version::parse(
            cached.current_version.trim_start_matches(['v', 'V']),
        )
        .unwrap_or_else(|_| Version::new(0, 0, 0));
        let target_semver = Version::parse(&target_version)
            .map_err(|_| AppError::InvalidInput("目标版本号格式不正确".to_string()))?;
        if target_semver <= current {
            return Err(AppError::InvalidInput(
                "目标版本不高于当前版本，无需下载更新".to_string(),
            ));
        }

        // 候选顺序：优先同一 target_version 的所有镜像（已按延迟升序排列）。
        let mut mirrors: Vec<&SourceCandidateDto> = cached
            .candidates
            .iter()
            .filter(|item| item.version == target_version)
            .collect();
        if !settings.auto_fallback || mirrors.len() <= 1 {
            mirrors.truncate(1);
        }
        if mirrors.is_empty() {
            return Err(AppError::NotFound(format!(
                "缓存中没有版本 {target_version} 的可用下载源，请重新检查更新"
            )));
        }

        let cancel = CancellationToken::new();
        {
            let mut slot = self
                .active_cancel
                .lock()
                .map_err(|_| AppError::Internal("下载锁状态异常".to_string()))?;
            *slot = Some(cancel.clone());
        }

        let dir = self.updates_dir().join(&target_version);
        std::fs::create_dir_all(&dir)?;

        let mut last_error: Option<AppError> = None;
        for (index, candidate) in mirrors.iter().enumerate() {
            if cancel.is_cancelled() {
                last_error = Some(AppError::Update("下载已取消".to_string()));
                break;
            }
            if index > 0 {
                let prev = mirrors[index - 1];
                let _ = on_event.send(UpdateEvent::Fallback {
                    from_channel: prev.channel.clone(),
                    to_channel: candidate.channel.clone(),
                    reason: last_error
                        .as_ref()
                        .map(|err| err.to_string())
                        .unwrap_or_else(|| "首选源下载失败".to_string()),
                });
            }

            let _ = on_event.send(UpdateEvent::Started {
                version: target_version.clone(),
                channel: candidate.channel.clone(),
                total_bytes: candidate.size_bytes,
            });

            match self
                .download_one_source(candidate, &target_version, &dir, &cancel, &on_event)
                .await
            {
                Ok(size_bytes) => {
                    let final_path = dir.join(&candidate.asset_name);
                    let path_string = final_path.to_string_lossy().to_string();
                    let _ = on_event.send(UpdateEvent::Completed {
                        version: target_version.clone(),
                        channel: candidate.channel.clone(),
                        file_path: path_string.clone(),
                        size_bytes,
                    });
                    self.clear_cancel_token(&cancel);
                    return Ok(path_string);
                }
                Err(err) => {
                    if cancel.is_cancelled() {
                        last_error = Some(AppError::Update("下载已取消".to_string()));
                        break;
                    }
                    tracing::warn!(
                        channel = %candidate.channel,
                        error = %err,
                        "应用更新包从该源下载失败，尝试下一可用镜像"
                    );
                    last_error = Some(err);
                }
            }
        }

        self.clear_cancel_token(&cancel);
        if cancel.is_cancelled() {
            let _ = on_event.send(UpdateEvent::Cancelled);
            return Err(AppError::Update("下载已取消".to_string()));
        }
        Err(last_error.unwrap_or_else(|| {
            AppError::Update("所有可用更新源均下载失败，请稍后重试或手动前往 Release 页下载".to_string())
        }))
    }

    fn clear_cancel_token(&self, token: &CancellationToken) {
        if let Ok(mut guard) = self.active_cancel.lock() {
            if guard.as_ref().is_some_and(|current| current == token) {
                *guard = None;
            }
        }
    }

    async fn download_one_source(
        &self,
        candidate: &SourceCandidateDto,
        version: &str,
        dir: &Path,
        cancel: &CancellationToken,
        on_event: &Channel<UpdateEvent>,
    ) -> AppResult<u64> {
        if !is_safe_file_name(&candidate.asset_name) {
            return Err(AppError::Update("安装包文件名不合法".to_string()));
        }
        let download_url = channels::validate_download_url(&candidate.download_url)?;
        let sig_url = channels::validate_download_url(&candidate.signature_url)?;

        // 先拉签名（很小），确认签名存在且可解析再下载几十 MB 的包。
        let sig_response = self
            .http_check
            .get(&sig_url)
            .send()
            .await
            .map_err(|err| AppError::Update(format!("签名文件请求失败: {err}")))?;
        if !sig_response.status().is_success() {
            return Err(AppError::Update(format!(
                "签名文件下载失败（HTTP {}）",
                sig_response.status()
            )));
        }
        let sig_bytes = sig_response
            .bytes()
            .await
            .map_err(|err| AppError::Update(format!("读取签名失败: {err}")))?;
        if sig_bytes.len() > 64 * 1024 {
            return Err(AppError::Update("签名文件大小异常".to_string()));
        }
        let sig_text = String::from_utf8(sig_bytes.to_vec())
            .map_err(|_| AppError::Update("签名文件不是有效文本".to_string()))?;
        let plain_sig = normalize_sig_text(&sig_text)?;
        Signature::decode(&plain_sig)
            .map_err(|err| AppError::Update(format!("签名格式无效: {err}")))?;

        let part_path = dir.join(format!("{}.part", candidate.asset_name));
        let final_path = dir.join(&candidate.asset_name);
        let _ = std::fs::remove_file(&part_path);

        let mut response = self
            .http_download
            .get(&download_url)
            .header(reqwest::header::ACCEPT, "application/octet-stream")
            .send()
            .await
            .map_err(|err| AppError::Update(format!("安装包请求失败: {err}")))?;
        if !response.status().is_success() {
            return Err(AppError::Update(format!(
                "安装包下载失败（HTTP {}）",
                response.status()
            )));
        }
        let total_bytes = response.content_length().or(candidate.size_bytes);
        if let Some(expected) = total_bytes {
            if expected > 512 * 1024 * 1024 {
                return Err(AppError::Update("安装包体积超过合理上限（512MB）".to_string()));
            }
        }

        let result: AppResult<u64> = async {
            let mut file = std::fs::File::create(&part_path)?;
            let mut downloaded: u64 = 0;
            let started = Instant::now();
            let mut last_emit = Instant::now();
            loop {
                let next_chunk = response.chunk();
                let chunk = tokio::select! {
                    _ = cancel.cancelled() => {
                        return Err(AppError::Update("下载已取消".to_string()));
                    }
                    timed = tokio::time::timeout(
                        Duration::from_secs(DOWNLOAD_IDLE_TIMEOUT_SECS),
                        next_chunk,
                    ) => {
                        match timed {
                            Ok(Ok(Some(bytes))) => bytes,
                            Ok(Ok(None)) => break,
                            Ok(Err(err)) => return Err(AppError::Update(format!("下载流中断: {err}"))),
                            Err(_) => return Err(AppError::Update(
                                "下载超时（30 秒未收到数据），建议切换其它下载源".to_string(),
                            )),
                        }
                    }
                };
                file.write_all(&chunk)?;
                downloaded += chunk.len() as u64;

                if last_emit.elapsed() >= Duration::from_millis(200) || (downloaded == total_bytes.unwrap_or(0)) {
                    let elapsed = started.elapsed().as_secs_f64().max(0.001);
                    let percent = match total_bytes {
                        Some(total) if total > 0 => ((downloaded as f64 / total as f64) * 100.0).min(100.0),
                        _ => 0.0,
                    };
                    let avg_speed = downloaded as f64 / elapsed;
                    let _ = on_event.send(UpdateEvent::Progress {
                        version: version.to_string(),
                        channel: candidate.channel.clone(),
                        downloaded_bytes: downloaded,
                        total_bytes,
                        percent,
                        bytes_per_sec: avg_speed,
                    });
                    last_emit = Instant::now();
                }
            }
            file.flush()?;
            drop(file);

            if let Some(total) = total_bytes {
                if downloaded != total {
                    return Err(AppError::Update(format!(
                        "安装包大小不完整（期望 {total} 字节，实收 {downloaded} 字节）"
                    )));
                }
            }
            if downloaded == 0 {
                return Err(AppError::Update("下载到的安装包为空".to_string()));
            }

            let _ = on_event.send(UpdateEvent::Verifying {
                version: version.to_string(),
                channel: candidate.channel.clone(),
            });

            let bytes = tokio::fs::read(&part_path)
                .await
                .map_err(|err| AppError::Update(format!("读取已下载安装包失败: {err}")))?;
            verify_package_bytes(&bytes, &sig_text, version)?;

            if final_path.exists() {
                std::fs::remove_file(&final_path)?;
            }
            std::fs::rename(&part_path, &final_path)?;
            let sig_path = dir.join(format!("{}.sig", candidate.asset_name));
            std::fs::write(sig_path, sig_text.as_bytes())?;
            Ok(downloaded)
        }
        .await;

        if result.is_err() {
            let _ = std::fs::remove_file(&part_path);
        }
        result
    }

    /// 安装前准备：重新从受控目录读取安装包与 `.sig`，再次验签后才交给安装器。
    pub async fn prepare_install(
        &self,
        app: &tauri::AppHandle,
        db: &Database,
        version: Option<&str>,
    ) -> AppResult<InstallPreparation> {
        let cached = self
            .load_cached_result(db)
            .ok_or_else(|| AppError::NotReady("请先检查并下载更新".to_string()))?;
        let target_version = version
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| channels::normalize_version(value))
            .transpose()?
            .or(cached.best_version)
            .ok_or_else(|| AppError::NotFound("未找到可安装的更新版本".to_string()))?;
        let candidate = cached
            .candidates
            .iter()
            .find(|item| item.version == target_version)
            .ok_or_else(|| AppError::NotFound(format!("找不到版本 {target_version} 的下载记录")))?;
        if !is_safe_file_name(&candidate.asset_name) {
            return Err(AppError::Update("安装包文件名不合法".to_string()));
        }

        let dir = self.updates_dir().join(&target_version);
        let file_path = dir.join(&candidate.asset_name);
        let sig_path = dir.join(format!("{}.sig", candidate.asset_name));
        let bytes = tokio::fs::read(&file_path).await.map_err(|err| {
            AppError::NotReady(format!("安装包不在本地或已被清理，请重新下载（{err}）"))
        })?;
        let sig_text = tokio::fs::read_to_string(&sig_path)
            .await
            .map_err(|err| AppError::Update(format!("读取本地签名失败，请重新下载: {err}")))?;
        verify_package_bytes(&bytes, &sig_text, &target_version)?;

        let path_str = file_path.to_string_lossy().to_string();

        #[cfg(not(target_os = "android"))]
        {
            use tauri_plugin_updater::UpdaterExt;

            let plain_sig = normalize_sig_text(&sig_text)?;
            let signature_b64 =
                base64::engine::general_purpose::STANDARD.encode(plain_sig.as_bytes());
            let entry = serde_json::json!({
                "signature": signature_b64,
                "url": candidate.download_url,
            });
            let manifest = serde_json::json!({
                "version": target_version,
                "notes": candidate.notes,
                "platforms": {
                    "windows-x86_64": entry,
                    "windows-x86_64-nsis": entry,
                }
            });

            let updater = app
                .updater_builder()
                .build()
                .map_err(|err| AppError::Update(format!("初始化更新器失败: {err}")))?;
            let update = updater
                .restore_update(manifest)
                .map_err(|err| AppError::Update(format!("初始化安装器失败: {err}")))?
                .ok_or_else(|| {
                    AppError::Update("安装器未识别该更新版本（可能不高于当前版本）".to_string())
                })?;

            tokio::task::spawn_blocking(move || update.install(&bytes))
                .await
                .map_err(|err| AppError::Update(format!("安装任务异常退出: {err}")))?
                .map_err(|err| AppError::Update(format!("安装失败: {err}")))?;

            return Ok(InstallPreparation {
                mode: "desktopInstaller",
                version: target_version,
                file_path: path_str,
            });
        }

        #[cfg(target_os = "android")]
        {
            let _ = app;
            Ok(InstallPreparation {
                mode: "androidPackage",
                version: target_version,
                file_path: path_str,
            })
        }
    }
}

fn empty_check_result(current_version: &str, now_ms: i64, from_cache: bool) -> UpdateCheckResult {
    UpdateCheckResult {
        current_version: current_version.to_string(),
        checked_at_ms: now_ms,
        from_cache,
        has_update: false,
        best_version: None,
        preferred_channel: None,
        candidates: Vec::new(),
        channel_statuses: Vec::new(),
    }
}

async fn fetch_one_channel(
    client: &reqwest::Client,
    channel: &str,
    repo: &str,
) -> AppResult<channels::ChannelRelease> {
    match channel {
        "github" => channels::fetch_github(client, repo).await,
        "gitee" => channels::fetch_gitee(client, repo).await,
        other => Err(AppError::InvalidInput(format!("未知更新渠道: {other}"))),
    }
}

fn is_safe_file_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 200
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
        && !name.contains('\0')
}

pub fn public_key() -> AppResult<PublicKey> {
    public_key_from_base64(UPDATER_PUBKEY_B64)
}

fn public_key_from_base64(pubkey_b64: &str) -> AppResult<PublicKey> {
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(pubkey_b64)
        .map_err(|err| AppError::Internal(format!("内置更新公钥 base64 解码失败: {err}")))?;
    let text = String::from_utf8(decoded)
        .map_err(|_| AppError::Internal("内置更新公钥编码异常".to_string()))?;
    PublicKey::decode(&text)
        .map_err(|err| AppError::Internal(format!("内置更新公钥无效: {err}")))
}

/// Tauri CLI 写出的 `.sig` 文件内容是「整段 minisign 文本再做一次 base64」；
/// 这里同时兼容裸 minisign 文本与 base64 文本，统一返回 minisign 文本。
pub fn normalize_sig_text(raw: &str) -> AppResult<String> {
    let trimmed = raw.trim();
    if trimmed.starts_with("untrusted comment:") {
        return Ok(trimmed.to_string());
    }
    let compact: String = trimmed.chars().filter(|ch| !ch.is_whitespace()).collect();
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .map_err(|err| AppError::Update(format!("签名不是有效的 base64 或 minisign 文本: {err}")))?;
    let text = String::from_utf8(decoded)
        .map_err(|_| AppError::Update("签名解码后不是 UTF-8 文本".to_string()))?;
    if !text.trim_start().starts_with("untrusted comment:") {
        return Err(AppError::Update("签名解码后缺少 minisign 头".to_string()));
    }
    Ok(text.trim().to_string())
}

/// Minisign 验签 + 强制校验 trusted comment 中的 `version:` 与发布版本一致。
pub fn verify_package_bytes(bytes: &[u8], sig_text: &str, expected_version: &str) -> AppResult<()> {
    verify_with_pubkey(bytes, sig_text, expected_version, UPDATER_PUBKEY_B64)
}

fn verify_with_pubkey(
    bytes: &[u8],
    sig_text: &str,
    expected_version: &str,
    pubkey_b64: &str,
) -> AppResult<()> {
    let key = public_key_from_base64(pubkey_b64)?;
    let plain_sig = normalize_sig_text(sig_text)?;
    let signature = Signature::decode(&plain_sig)
        .map_err(|err| AppError::Update(format!("签名解析失败: {err}")))?;
    key.verify(bytes, &signature, true)
        .map_err(|err| AppError::Update(format!("安装包签名验证未通过，已拒绝安装（{err}）")))?;

    let signed_version = signature
        .trusted_comment()
        .split('\t')
        .find_map(|field| field.strip_prefix("version:"))
        .ok_or_else(|| {
            AppError::Update(
                "签名未绑定应用版本号（缺少 version 字段），为防止降级攻击已拒绝安装".to_string(),
            )
        })?;
    let signed_semver = Version::parse(signed_version.trim().trim_start_matches(['v', 'V']))
        .map_err(|_| AppError::Update("签名内绑定的版本号格式异常".to_string()))?;
    let expected_semver = Version::parse(expected_version.trim().trim_start_matches(['v', 'V']))
        .map_err(|_| AppError::Update("目标版本号格式异常".to_string()))?;
    if signed_semver != expected_semver {
        return Err(AppError::Update(format!(
            "签名绑定版本（{signed_version}）与目标版本（{expected_version}）不一致，已拒绝安装"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::migration;

    fn test_db() -> (tempfile::TempDir, Database) {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("test.db")).unwrap();
        db.with_conn(|conn| {
            migration::run_migrations(conn)?;
            Ok(())
        })
        .unwrap();
        (temp, db)
    }

    #[test]
    fn settings_default_is_auto_and_opt_in_autocheck() {
        let (temp, db) = test_db();
        let manager = UpdateManager::new(temp.path().to_path_buf());
        let settings = manager.load_settings(&db);
        assert_eq!(settings.channel, ChannelSetting::Auto);
        assert!(settings.auto_fallback);
        assert!(!settings.auto_check);
        assert_eq!(settings.github_repo, "Zhun-Xi/AI-Bulter");
        assert_eq!(settings.gitee_repo, "zhun-xi/ai-bulter");
    }

    #[test]
    fn save_settings_normalizes_repo_urls_and_rejects_bad_input() {
        let (temp, db) = test_db();
        let manager = UpdateManager::new(temp.path().to_path_buf());
        let mut settings = UpdateSettings::default();
        settings.github_repo = "https://github.com/Zhun-Xi/AI-Bulter/".into();
        settings.gitee_repo = "my-name/my_repo.git".into();
        let saved = manager.save_settings(&db, settings).unwrap();
        assert_eq!(saved.github_repo, "Zhun-Xi/AI-Bulter");
        assert_eq!(saved.gitee_repo, "my-name/my_repo");

        let reloaded = manager.load_settings(&db);
        assert_eq!(reloaded.gitee_repo, "my-name/my_repo");

        let mut bad = UpdateSettings::default();
        bad.gitee_repo = "../../evil".into();
        assert!(manager.save_settings(&db, bad).is_err());
    }

    #[test]
    fn file_name_safety_blocks_path_traversal() {
        assert!(is_safe_file_name("AI-Bulter_0.2.0_arm64.apk"));
        assert!(!is_safe_file_name("../evil.apk"));
        assert!(!is_safe_file_name("dir/evil.apk"));
        assert!(!is_safe_file_name(""));
    }

    #[test]
    fn cache_roundtrip_preserves_candidates() {
        let (temp, db) = test_db();
        let manager = UpdateManager::new(temp.path().to_path_buf());
        let mut cached = empty_check_result("0.1.0", 12345, false);
        cached.has_update = true;
        cached.best_version = Some("0.2.0".into());
        cached.preferred_channel = Some("gitee".into());
        cached.candidates.push(SourceCandidateDto {
            channel: "gitee".into(),
            version: "0.2.0".into(),
            tag_name: "v0.2.0".into(),
            title: "0.2.0".into(),
            notes: "notes".into(),
            pub_date: None,
            release_url: "https://gitee.com/zhun-xi/ai-bulter/releases/tag/v0.2.0".into(),
            asset_name: "AI-Bulter_0.2.0_arm64.apk".into(),
            signature_name: "AI-Bulter_0.2.0_arm64.apk.sig".into(),
            size_bytes: Some(1024),
            download_url: "https://gitee.com/zhun-xi/ai-bulter/releases/download/v0.2.0/AI-Bulter_0.2.0_arm64.apk".into(),
            signature_url: "https://gitee.com/zhun-xi/ai-bulter/releases/download/v0.2.0/AI-Bulter_0.2.0_arm64.apk.sig".into(),
            latency_ms: 180,
        });
        manager.save_cached_result(&db, &cached);
        let loaded = manager.load_cached_result(&db).expect("缓存应能读回");
        assert!(loaded.has_update);
        assert_eq!(loaded.candidates.len(), 1);
        assert_eq!(loaded.candidates[0].latency_ms, 180);
    }

    #[test]
    fn verify_rejects_invalid_signature_or_version() {
        let payload = b"hello ai-bulter update".to_vec();
        assert!(verify_package_bytes(&payload, "not a signature", "0.2.0").is_err());
        assert!(public_key().is_ok());
    }

    #[test]
    fn verify_accepts_real_tauri_sig_and_enforces_bound_version() {
        // 由 `pnpm tauri signer sign --app-version 0.2.0` 用一次性测试密钥生成。
        const TEST_PUB: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDUxMDgwMjNGRjRENzc0M0MKUldROGROZjBQd0lJVWZkdDFEYXN4M08wY2Q2QVZXTFhyMTVtQlI2ZHY5Ukc2MklzQ2FFQUNGVUQK";
        const TAURI_SIG_FILE_CONTENT: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVROGROZjBQd0lJVVFFQTRhSmJIVGg4ME9PMktqOEU5Tk90em9uSzUrSUdHUndSaS9tczhLZmcrM0p1Q3NjbVlnYnBTNXlLUTd1N2pFOUk2MnlZeDIyMDg3TVdjU2M2RWdFPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4NTM1MjA1CWZpbGU6Zml4dHVyZS5iaW4JdmVyc2lvbjowLjIuMApXSHAxSU56OFhmNDYzN1lJREd2VGdxMS95eEh0TWZnVzd3NUhTeWltUC85dWc2QVU1TTJlbExScGkzMytiMEFKWXJOM3NDbVAzaTFFMnJxU3pZeGxBZz09Cg==";
        let payload = b"AI-Bulter update fixture payload\n";

        // 1. Tauri 的 base64 .sig 原文可直接验签通过。
        assert!(verify_with_pubkey(payload, TAURI_SIG_FILE_CONTENT, "0.2.0", TEST_PUB).is_ok());

        // 2. 解包后的裸 minisign 文本同样可验签通过。
        let plain = normalize_sig_text(TAURI_SIG_FILE_CONTENT).unwrap();
        assert!(plain.contains("\tversion:0.2.0"));
        assert!(verify_with_pubkey(payload, &plain, "0.2.0", TEST_PUB).is_ok());

        // 3. 版本不匹配（篡改 Release tag）拒绝；字节被改动也拒绝。
        assert!(verify_with_pubkey(payload, TAURI_SIG_FILE_CONTENT, "0.3.0", TEST_PUB).is_err());
        assert!(verify_with_pubkey(
            b"AI-Bulter update fixture payload?",
            TAURI_SIG_FILE_CONTENT,
            "0.2.0",
            TEST_PUB,
        )
        .is_err());
        // 4. 正式公钥验测试密钥签名必须失败（防止拿别的签名顶替）。
        assert!(verify_package_bytes(payload, TAURI_SIG_FILE_CONTENT, "0.2.0").is_err());
    }

    #[test]
    fn update_events_serialize_to_camel_case_contract() {
        let started = serde_json::to_value(UpdateEvent::Started {
            version: "0.2.0".into(),
            channel: "gitee".into(),
            total_bytes: Some(1024),
        })
        .unwrap();
        assert_eq!(
            started,
            serde_json::json!({
                "type": "started",
                "version": "0.2.0",
                "channel": "gitee",
                "totalBytes": 1024
            })
        );
        let cancelled = serde_json::to_value(UpdateEvent::Cancelled).unwrap();
        assert_eq!(cancelled, serde_json::json!({ "type": "cancelled" }));
        let progress = serde_json::to_value(UpdateEvent::Progress {
            version: "0.2.0".into(),
            channel: "github".into(),
            downloaded_bytes: 512,
            total_bytes: Some(1024),
            percent: 50.0,
            bytes_per_sec: 1024.0,
        })
        .unwrap();
        assert_eq!(progress["downloadedBytes"], 512);
        assert_eq!(progress["bytesPerSec"], 1024.0);
    }

    #[test]
    fn updates_dir_is_under_data_dir() {
        let temp = tempfile::tempdir().unwrap();
        let manager = UpdateManager::new(temp.path().to_path_buf());
        assert_eq!(
            manager.updates_dir(),
            temp.path().join("updates")
        );
    }
}
