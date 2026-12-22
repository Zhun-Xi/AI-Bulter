//! 本地向量模型：基于 fastembed `MultilingualE5Small` 的 384 维文本向量。
//!
//! 模型文件由本模块通过 reqwest 自行下载（支持 `HF_ENDPOINT` 镜像），
//! 再用 `TextEmbedding::try_new_from_user_defined` 本地加载，完全不经过 hf-hub。
//! 模型按需懒加载，加载与推理都在 `spawn_blocking` 中执行；
//! 首次初始化由单一异步锁串行化，失败后可再次尝试（配合「在记忆页重试加载」）。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use fastembed::{
    InitOptionsUserDefined, Pooling, TextEmbedding, TokenizerFiles, UserDefinedEmbeddingModel,
};
use futures_util::StreamExt;

use crate::error::{AppError, AppResult};
use crate::memory::models::{
    MemoryEmbeddingPhase, MemoryEmbeddingRebuildStatus, MemoryEmbeddingSource, MemoryEmbeddingState,
    MemoryEmbeddingStatus,
};
use crate::memory::vector::normalize_embedding;

pub const EMBEDDING_MODEL_ID: &str = "multilingual-e5-small";
pub const EMBEDDING_DIM: usize = 384;

/// 模型仓库与推理超参。
const MODEL_REPO: &str = "intfloat/multilingual-e5-small";
const MODEL_MAX_LENGTH: usize = 512;
const DEFAULT_DOWNLOAD_BASE: &str = "https://hf-mirror.com";
const FALLBACK_DOWNLOAD_BASE: &str = "https://huggingface.co";
const PROGRESS_LOG_BYTES: u64 = 10 * 1024 * 1024;
/// 下载进度对外刷新的最小步长。
const PROGRESS_UPDATE_BYTES: u64 = 1024 * 1024;
/// 连接建立上限与流式读取的空闲上限；长时间无数据时切换到下一个基址。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const READ_IDLE_TIMEOUT: Duration = Duration::from_secs(90);

/// E5 模型要求文档与查询使用不同前缀。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EmbedKind {
    Query,
    Passage,
}

impl EmbedKind {
    pub const fn prefix(self) -> &'static str {
        match self {
            EmbedKind::Query => "query: ",
            EmbedKind::Passage => "passage: ",
        }
    }
}

/// 记忆服务通过 `Arc<dyn Embedder>` 持有具体实现，便于测试替换为假模型。
pub trait Embedder: Send + Sync {
    fn embed(
        &self,
        texts: Vec<String>,
        kind: EmbedKind,
    ) -> Pin<Box<dyn std::future::Future<Output = AppResult<Vec<Vec<f32>>>> + Send + '_>>;

    fn status(&self) -> MemoryEmbeddingStatus;

    /// 该 embedder 产出的向量是否带 e5 家族的各向异性基线。
    ///
    /// 真实 `multilingual-e5-small` 对任意两段中文的裸余弦在 0.81–0.87，
    /// 检索层在「候选太少、无法中心化」时需要扣掉这个基线；测试替身
    /// （`FakeEmbedder`）的向量没有这个性质，扣减反而会把正确命中扣没。
    /// 默认按生产模型返回 `true`，测试替身覆写为 `false`。
    fn has_anisotropic_baseline(&self) -> bool {
        true
    }

    /// 显式下载（或确认已缓存）并加载模型。
    ///
    /// 只有用户主动点击「下载」时才应该走到这里；对话路径绝不能调用它，
    /// 否则又变成静默下载 465MB。
    fn ensure_downloaded(
        &self,
    ) -> Pin<Box<dyn std::future::Future<Output = AppResult<()>> + Send + '_>>;

    /// 预热：只把**已缓存**的模型加载进内存，缺文件就静默失败。
    ///
    /// 启动时调用，让首次对话不必再等 ONNX 会话构建。与 `ensure_downloaded` 的分界
    /// 是硬性的：这里绝不会发起任何下载，所以用户没同意下载时也可以放心调用。
    fn warm_up_cached(
        &self,
    ) -> Pin<Box<dyn std::future::Future<Output = ()> + Send + '_>> {
        // 默认实现什么也不做：测试替身与不支持预热的实现不必关心启动时序。
        Box::pin(async {})
    }

    /// 从压缩包/目录导入模型文件并尝试加载。
    ///
    /// 测试替身没有真实模型文件，默认实现直接报「不支持」，避免测试误用。
    fn import_model(
        &self,
        _source: std::path::PathBuf,
    ) -> Pin<Box<dyn std::future::Future<Output = AppResult<()>> + Send + '_>> {
        Box::pin(async {
            Err(AppError::InvalidInput(
                "当前向量模型不支持从文件导入".to_string(),
            ))
        })
    }
}

/// 模型状态：`Ready` 里的实例用 `StdMutex` 包裹，因为 fastembed 的 `embed` 需要 `&mut self`。
enum LoadedModel {
    NotLoaded,
    Loading,
    Ready(Arc<StdMutex<TextEmbedding>>),
    Failed(String),
}

/// 模型文件下载进度快照；只在内存中，不落库。
#[derive(Debug, Clone, Default)]
pub struct DownloadProgress {
    /// 当前文件的已下载字节。
    pub downloaded_bytes: u64,
    /// 当前文件的总字节（未知为 0）。
    pub total_bytes: u64,
    /// 当前正在下载的文件名。
    pub current_file: Option<String>,
    /// 已完成下载的文件数，用于展示「第 i/5 个文件」。
    pub files_done: usize,
    /// 本次会话累计已下载字节（跨文件累加，用于总进度）。
    pub session_downloaded_bytes: u64,
    /// 本次会话需要下载的总字节（各文件内容长度之和）。
    pub session_total_bytes: u64,
}

pub struct LocalEmbedder {
    cache_dir: PathBuf,
    init_lock: tokio::sync::Mutex<()>,
    model: StdMutex<LoadedModel>,
    progress: StdMutex<DownloadProgress>,
}

impl LocalEmbedder {
    /// 优先使用 `FASTEMBED_CACHE_DIR`，否则 `<data_dir>/models/fastembed`。
    ///
    /// 目录创建失败只记录日志，真正加载时会再给出可读错误。
    pub fn new(data_dir: &Path) -> Self {
        let cache_dir = std::env::var_os("FASTEMBED_CACHE_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| data_dir.join("models").join("fastembed"));
        let cache_dir = std::path::absolute(&cache_dir).unwrap_or(cache_dir);
        if let Err(error) = std::fs::create_dir_all(&cache_dir) {
            tracing::warn!(
                error = %error,
                path = %cache_dir.display(),
                "创建向量模型缓存目录失败"
            );
        }
        Self {
            cache_dir,
            init_lock: tokio::sync::Mutex::new(()),
            model: StdMutex::new(LoadedModel::NotLoaded),
            progress: StdMutex::new(DownloadProgress::default()),
        }
    }

    pub fn cache_dir(&self) -> &Path {
        &self.cache_dir
    }

    /// 状态读取只用同步锁、不跨 `.await`，避免污染异步任务。
    fn status_snapshot(&self) -> MemoryEmbeddingStatus {
        let state = self.lock_model();
        let (state_value, error) = match &*state {
            LoadedModel::NotLoaded => (MemoryEmbeddingState::NotLoaded, None),
            LoadedModel::Loading => (MemoryEmbeddingState::Loading, None),
            LoadedModel::Ready(_) => (MemoryEmbeddingState::Ready, None),
            LoadedModel::Failed(message) => (MemoryEmbeddingState::Failed, Some(message.clone())),
        };
        let is_loading = matches!(&*state, LoadedModel::Loading);
        drop(state);
        let (
            downloaded_bytes,
            total_bytes,
            current_file,
            files_done,
            session_downloaded_bytes,
            session_total_bytes,
        ) = {
            let progress = lock_progress(&self.progress);
            (
                progress.downloaded_bytes,
                progress.total_bytes,
                progress.current_file.clone(),
                progress.files_done,
                progress.session_downloaded_bytes,
                progress.session_total_bytes,
            )
        };
        let files_total = model_file_specs().len();
        // 阶段判定：有下载中的文件 = 下载；loading 但没有文件 = 构建 ONNX 会话。
        let phase = if current_file.is_some() && downloaded_bytes > 0 {
            MemoryEmbeddingPhase::Downloading
        } else if is_loading {
            if current_file.is_some() {
                MemoryEmbeddingPhase::Downloading
            } else {
                MemoryEmbeddingPhase::Loading
            }
        } else {
            MemoryEmbeddingPhase::Idle
        };
        MemoryEmbeddingStatus {
            state: state_value,
            model: EMBEDDING_MODEL_ID.to_string(),
            dim: EMBEDDING_DIM,
            cache_dir: self.cache_dir.to_string_lossy().into_owned(),
            error: error.clone(),
            cache_ready: model_cache_complete(&self.cache_dir),
            phase,
            files_done,
            files_total,
            downloaded_bytes,
            total_bytes,
            overall_downloaded_bytes: session_downloaded_bytes,
            overall_total_bytes: session_total_bytes,
            overall_percent: download_percent(session_downloaded_bytes, session_total_bytes),
            current_file,
            percent: download_percent(downloaded_bytes, total_bytes),
            source: MemoryEmbeddingSource::Local,
            provider_config_id: None,
            provider_name: None,
            local_state: state_value,
            local_model: EMBEDDING_MODEL_ID.to_string(),
            local_dim: EMBEDDING_DIM,
            local_error: error,
            mismatched_memory_count: 0,
            total_memory_count: 0,
            rebuild: MemoryEmbeddingRebuildStatus::default(),
        }
    }

    fn lock_model(&self) -> std::sync::MutexGuard<'_, LoadedModel> {
        self.model
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn find_ready_model(&self) -> Option<Arc<StdMutex<TextEmbedding>>> {
        match &*self.lock_model() {
            LoadedModel::Ready(model) => Some(Arc::clone(model)),
            _ => None,
        }
    }

    fn set_loading(&self) {
        *self.lock_model() = LoadedModel::Loading;
    }

    fn set_ready(&self, model: Arc<StdMutex<TextEmbedding>>) {
        *self.lock_model() = LoadedModel::Ready(model);
    }

    fn set_failed(&self, message: String) {
        *self.lock_model() = LoadedModel::Failed(message);
    }

    /// 忘了当前已加载的模型：文件被外部替换（导入）后需要重新加载。
    /// 只清内存态，不删磁盘文件。
    fn reset_loaded_state(&self) {
        *self.lock_model() = LoadedModel::NotLoaded;
        finish_download_progress(&self.progress);
    }

    /// 导入模型后立即加载（只读缓存，不下载）。导入已保证文件齐备，失败只影响状态。
    pub async fn load_imported_cached(&self) -> AppResult<()> {
        self.load_cached_model().await.map(|_| ())
    }

    /// 只加载**已缓存**的模型；缺文件直接报错，绝不触发下载。
    ///
    /// 对话路径走这里：用户没同意下载时，一次 embedding 请求不应该悄悄拉 465MB。
    /// 下载只能由 `load_memory_embedding` 命令显式发起。
    async fn load_cached_model(&self) -> AppResult<Arc<StdMutex<TextEmbedding>>> {        if let Some(model) = self.find_ready_model() {
            return Ok(model);
        }

        let _init_guard = self.init_lock.lock().await;
        // 等锁期间可能已被其他调用加载完成。
        if let Some(model) = self.find_ready_model() {
            return Ok(model);
        }

        // 先确认文件齐备；这里不下载，缺什么就报什么。
        if let Some(detail) = self.missing_model_detail() {
            self.set_failed(detail.clone());
            return Err(model_unavailable_error(&detail));
        }

        self.set_loading();
        let cache_dir = self.cache_dir.clone();
        let loaded = tokio::task::spawn_blocking(move || load_local_model(&cache_dir)).await;

        match loaded {
            Ok(Ok(model)) => {
                let model = Arc::new(StdMutex::new(model));
                self.set_ready(Arc::clone(&model));
                Ok(model)
            }
            Ok(Err(detail)) => {
                self.set_failed(detail.clone());
                Err(model_unavailable_error(&detail))
            }
            Err(error) => {
                let detail = format!("模型加载任务失败: {error}");
                self.set_failed(detail.clone());
                Err(model_unavailable_error(&detail))
            }
        }
    }

    /// 显式下载并加载模型；仅供 `load_memory_embedding` 命令调用。
    async fn download_and_load_model(&self) -> AppResult<Arc<StdMutex<TextEmbedding>>> {
        if let Some(model) = self.find_ready_model() {
            return Ok(model);
        }

        let _init_guard = self.init_lock.lock().await;
        if let Some(model) = self.find_ready_model() {
            return Ok(model);
        }

        self.set_loading();
        let cache_dir = self.cache_dir.clone();

        // 先确保五个模型文件都在本地，再进入同步的 ONNX 会话构建。
        if let Err(detail) = ensure_model_files(&cache_dir, &self.progress).await {
            self.set_failed(detail.clone());
            return Err(model_unavailable_error(&detail));
        }

        let loaded = tokio::task::spawn_blocking(move || load_local_model(&cache_dir)).await;

        match loaded {
            Ok(Ok(model)) => {
                let model = Arc::new(StdMutex::new(model));
                self.set_ready(Arc::clone(&model));
                Ok(model)
            }
            Ok(Err(detail)) => {
                self.set_failed(detail.clone());
                Err(model_unavailable_error(&detail))
            }
            Err(error) => {
                let detail = format!("模型加载任务失败: {error}");
                self.set_failed(detail.clone());
                Err(model_unavailable_error(&detail))
            }
        }
    }

    /// 返回缺失文件的说明；文件齐备时返回 `None`。只读检查，不下载。
    fn missing_model_detail(&self) -> Option<String> {
        let dir = model_dir(&self.cache_dir);
        let missing: Vec<&'static str> = model_file_specs()
            .into_iter()
            .filter(|(_, local)| !file_ready(&dir.join(local)))
            .map(|(_, local)| local)
            .collect();
        if missing.is_empty() {
            return None;
        }
        Some(format!(
            "向量模型尚未下载（缺少 {}），请在「设置 → 记忆」中下载后再启用记忆检索",
            missing.join("、")
        ))
    }

    /// 从压缩包或目录导入向量模型文件。
    ///
    /// 支持的输入：
    /// - `.zip` 压缩包：递归扫描条目，按文件名认出 5 个必需文件
    ///   （`model.onnx` / `tokenizer.json` / `config.json` /
    ///   `special_tokens_map.json` / `tokenizer_config.json`）；
    /// - 目录：递归查找同样的 5 个文件（适合从电脑上已下载好的缓存目录直接拷）。
    ///
    /// 只搬运这 5 个必需文件到 `<cache>/<model_id>/`，其余条目忽略——
    /// 用户从 HuggingFace 整包下载的仓库里还会带 `.gitattributes`、README 等无关文件。
    /// 全部找齐后才落盘（先写临时目录再整体替换），避免留下半套模型。
    pub fn import_model_from(&self, source: &Path) -> AppResult<Vec<String>> {
        let dir = model_dir(&self.cache_dir);
        std::fs::create_dir_all(&dir)?;

        let specs = model_file_specs();
        let required: Vec<&'static str> = specs.iter().map(|(_, local)| *local).collect();
        // 先收到内存里：模型文件最大约 90MB，可接受；好处是「找齐才写」，失败无残留。
        let mut collected: BTreeMap<&'static str, Vec<u8>> = BTreeMap::new();

        if source.is_dir() {
            collect_model_files_from_dir(source, &required, &mut collected)?;
        } else {
            collect_model_files_from_zip(source, &required, &mut collected)?;
        }

        let missing: Vec<&str> = required
            .iter()
            .copied()
            .filter(|name| !collected.contains_key(name))
            .collect();
        if !missing.is_empty() {
            return Err(AppError::InvalidInput(format!(
                "压缩包/目录里缺少向量模型文件：{}。需要的是 HuggingFace 仓库里的 {}",
                missing.join("、"),
                required.join(" / ")
            )));
        }

        // 整体写入：先写进临时目录，成功后逐个 rename 到目标位置。
        let staging = self.cache_dir.join(format!(".import-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&staging)?;
        for (name, bytes) in &collected {
            if let Err(error) = std::fs::write(staging.join(name), bytes) {
                let _ = std::fs::remove_dir_all(&staging);
                return Err(AppError::Io(error));
            }
        }
        for name in &required {
            let from = staging.join(name);
            let to = dir.join(name);
            if let Err(error) = std::fs::rename(&from, &to) {
                let _ = std::fs::remove_dir_all(&staging);
                return Err(AppError::Io(error));
            }
        }
        let _ = std::fs::remove_dir_all(&staging);

        // 文件换了就要重新加载：清掉旧状态，让下次 ensure_ready 走加载路径。
        self.reset_loaded_state();

        Ok(required.iter().map(|name| (*name).to_string()).collect())
    }
}

impl Embedder for LocalEmbedder {
    fn embed(
        &self,
        texts: Vec<String>,
        kind: EmbedKind,
    ) -> Pin<Box<dyn std::future::Future<Output = AppResult<Vec<Vec<f32>>>> + Send + '_>> {
        Box::pin(async move {
            if texts.is_empty() {
                return Ok(Vec::new());
            }

            // 只用已缓存的模型：下载必须由用户显式发起。
            let model = self.load_cached_model().await?;
            let prefixed: Vec<String> = texts
                .iter()
                .map(|text| format!("{}{}", kind.prefix(), text))
                .collect();
            let expected = prefixed.len();

            let embedded = tokio::task::spawn_blocking(move || {
                let mut guard = model
                    .lock()
                    .map_err(|_| "向量模型推理锁已中毒".to_string())?;
                guard
                    .embed(prefixed, None)
                    .map_err(|error| error.to_string())
            })
            .await
            .map_err(|error| model_unavailable_error(&format!("推理任务失败: {error}")))?;

            let mut vectors = embedded.map_err(|detail| model_unavailable_error(&detail))?;
            if vectors.len() != expected {
                return Err(AppError::Internal(format!(
                    "向量模型返回数量不匹配：期望 {expected}，实际 {}",
                    vectors.len()
                )));
            }
            for values in vectors.iter_mut() {
                normalize_embedding(values);
            }
            Ok(vectors)
        })
    }

    fn status(&self) -> MemoryEmbeddingStatus {
        self.status_snapshot()
    }

    fn ensure_downloaded(
        &self,
    ) -> Pin<Box<dyn std::future::Future<Output = AppResult<()>> + Send + '_>> {
        Box::pin(async move {
            // 统一返回 ()：状态与进度都从 `status()` 读，调用方不关心实例。
            self.download_and_load_model().await.map(|_| ())
        })
    }

    fn warm_up_cached(&self) -> Pin<Box<dyn std::future::Future<Output = ()> + Send + '_>> {
        Box::pin(async move {
            // 已经就绪：无事可做，别在每次启动都重建 ONNX 会话。
            if self.find_ready_model().is_some() {
                return;
            }
            // 文件不齐就直接退出：`load_cached_model` 会把状态写成 Failed，
            // 而「用户还没下载过」不该在启动时被当成加载失败去打扰界面。
            if !model_cache_complete(&self.cache_dir) {
                return;
            }
            match self.load_cached_model().await {
                Ok(_) => tracing::info!("向量模型已在启动阶段预热完成"),
                // 文件齐备但构建失败（文件损坏、内存不足）：记一笔就好，
                // 界面上的重试入口会给出真实原因。
                Err(error) => tracing::warn!(error = %error, "向量模型启动预热失败"),
            }
        })
    }

    fn import_model(
        &self,
        source: std::path::PathBuf,
    ) -> Pin<Box<dyn std::future::Future<Output = AppResult<()>> + Send + '_>> {
        Box::pin(async move {
            self.import_model_from(&source)?;
            // 导入已保证文件齐备；加载失败会写进状态，由前端从 status 看到。
            let _ = self.load_imported_cached().await;
            Ok(())
        })
    }
}

/// 统一的模型不可用错误：消息必须包含「向量模型」与下一步指引。
///
/// 用 `NotReady` 而非 `Internal`：模型未下载是可预期的环境状态，不是程序故障。
/// `detail` 可能已带下载指引（如 missing_model_detail 的文案），此时不再重复拼接。
fn model_unavailable_error(detail: &str) -> AppError {
    let suffix = if detail.contains("请在") || detail.contains("下载") {
        ""
    } else {
        "；请在记忆页重试加载"
    };
    AppError::NotReady(format!("向量模型不可用：{detail}{suffix}"))
}

fn lock_progress(
    progress: &StdMutex<DownloadProgress>,
) -> std::sync::MutexGuard<'_, DownloadProgress> {
    progress
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 下载百分比：总大小未知时为 0。
fn download_percent(downloaded_bytes: u64, total_bytes: u64) -> f64 {
    if total_bytes == 0 {
        0.0
    } else {
        downloaded_bytes as f64 / total_bytes as f64 * 100.0
    }
}

/// 开始下载单个文件：记录文件名并清零字节计数。
fn start_download_progress(
    progress: &StdMutex<DownloadProgress>,
    remote: &str,
    files_done: usize,
) {
    let mut guard = lock_progress(progress);
    guard.current_file = Some(remote.to_string());
    guard.downloaded_bytes = 0;
    guard.total_bytes = 0;
    guard.files_done = files_done;
    // 注意：session_* 不清零，跨文件累加才能给出总进度。
}

/// 单个文件下载完成后递增已完成计数。
fn mark_file_done(progress: &StdMutex<DownloadProgress>) {
    let mut guard = lock_progress(progress);
    guard.files_done = guard.files_done.saturating_add(1);
}

fn set_download_total_bytes(progress: &StdMutex<DownloadProgress>, total_bytes: Option<u64>) {
    let mut guard = lock_progress(progress);
    let resolved = total_bytes.unwrap_or(0);
    // 同一文件重复设置（重试基址）不应重复累加。
    if resolved > 0 && guard.total_bytes != resolved {
        guard.session_total_bytes = guard
            .session_total_bytes
            .saturating_sub(guard.total_bytes)
            .saturating_add(resolved);
    }
    guard.total_bytes = resolved;
}

fn add_downloaded_bytes(progress: &StdMutex<DownloadProgress>, bytes: u64) {
    let mut guard = lock_progress(progress);
    guard.downloaded_bytes += bytes;
    guard.session_downloaded_bytes = guard.session_downloaded_bytes.saturating_add(bytes);
}

/// 文件完成或整体失败后清空进度，避免展示过期的下载状态。
fn finish_download_progress(progress: &StdMutex<DownloadProgress>) {
    *lock_progress(progress) = DownloadProgress::default();
}

/// 需要在导入时认出的模型文件名，按「扁平化后的本地名」匹配。
fn collect_model_files_from_dir(
    root: &Path,
    required: &[&'static str],
    collected: &mut BTreeMap<&'static str, Vec<u8>>,
) -> AppResult<()> {
    // 广度优先：先看根目录，再逐层深入；找到即停（同名文件只取第一个）。
    let mut pending = vec![root.to_path_buf()];
    while let Some(dir) = pending.pop() {
        if collected.len() == required.len() {
            return Ok(());
        }
        let entries = match std::fs::read_dir(&dir) {
            Ok(entries) => entries,
            // 单个子目录无权限不应中断整体导入。
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                pending.push(path);
                continue;
            }
            let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
                continue;
            };
            let Some(slot) = required.iter().find(|want| **want == name) else {
                continue;
            };
            if collected.contains_key(slot) {
                continue;
            }
            let bytes = std::fs::read(&path)?;
            if bytes.is_empty() {
                continue;
            }
            collected.insert(slot, bytes);
        }
    }
    Ok(())
}

fn collect_model_files_from_zip(
    archive_path: &Path,
    required: &[&'static str],
    collected: &mut BTreeMap<&'static str, Vec<u8>>,
) -> AppResult<()> {
    let file = std::fs::File::open(archive_path)?;
    let mut archive = zip::ZipArchive::new(file).map_err(|err| {
        AppError::InvalidInput(format!("无法读取压缩包（仅支持 zip）：{err}"))
    })?;
    for index in 0..archive.len() {
        if collected.len() == required.len() {
            break;
        }
        let mut entry = match archive.by_index(index) {
            Ok(entry) => entry,
            Err(_) => continue,
        };
        if entry.is_dir() {
            continue;
        }
        // 压缩包内可能带目录前缀（如 `multilingual-e5-small-main/model.onnx`），只看文件名。
        let name = entry
            .enclosed_name()
            .and_then(|path| path.file_name().map(|value| value.to_owned()))
            .and_then(|value| value.to_str().map(str::to_string));
        let Some(name) = name else {
            continue;
        };
        let Some(slot) = required.iter().find(|want| **want == name) else {
            continue;
        };
        if collected.contains_key(slot) {
            continue;
        }
        let mut bytes = Vec::with_capacity(entry.size() as usize);
        if std::io::copy(&mut entry, &mut bytes).is_err() || bytes.is_empty() {
            continue;
        }
        collected.insert(slot, bytes);
    }
    Ok(())
}

/// 模型文件在缓存目录中的专属子目录。
fn model_dir(cache_dir: &Path) -> PathBuf {
    cache_dir.join(EMBEDDING_MODEL_ID)
}

/// 需要下载的仓库文件与本地文件名，ONNX 模型落到子目录扁平化的 `model.onnx`。
fn model_file_specs() -> [(&'static str, &'static str); 5] {
    [
        ("onnx/model.onnx", "model.onnx"),
        ("tokenizer.json", "tokenizer.json"),
        ("config.json", "config.json"),
        ("special_tokens_map.json", "special_tokens_map.json"),
        ("tokenizer_config.json", "tokenizer_config.json"),
    ]
}

/// 下载基址：`HF_ENDPOINT` 优先，其次 hf-mirror，最后官方站；去重保序。
fn download_base_urls() -> Vec<String> {
    let configured = std::env::var("HF_ENDPOINT")
        .ok()
        .map(|endpoint| endpoint.trim().trim_end_matches('/').to_string())
        .filter(|endpoint| !endpoint.is_empty());

    let mut bases = Vec::new();
    if let Some(endpoint) = configured {
        bases.push(endpoint);
    }
    for fallback in [DEFAULT_DOWNLOAD_BASE, FALLBACK_DOWNLOAD_BASE] {
        if !bases.iter().any(|base| base == fallback) {
            bases.push(fallback.to_string());
        }
    }
    bases
}

/// 五个模型文件是否已全部存在且非空；用于区分「需要下载」与「只需加载」。
fn model_cache_complete(cache_dir: &Path) -> bool {
    let dir = model_dir(cache_dir);
    model_file_specs()
        .iter()
        .all(|(_, local)| file_ready(&dir.join(local)))
}

/// 已存在且非空的文件视为可复用，避免重复下载。
fn file_ready(path: &Path) -> bool {
    std::fs::metadata(path)
        .map(|metadata| metadata.is_file() && metadata.len() > 0)
        .unwrap_or(false)
}

fn tmp_path(target: &Path) -> PathBuf {
    let mut name = target.as_os_str().to_os_string();
    name.push(".tmp");
    PathBuf::from(name)
}

/// 确保五个模型文件都在本地；任一文件在所有基址都失败时返回可读细节。
async fn ensure_model_files(
    cache_dir: &Path,
    progress: &StdMutex<DownloadProgress>,
) -> Result<(), String> {
    let dir = model_dir(cache_dir);
    std::fs::create_dir_all(&dir)
        .map_err(|error| format!("缓存目录创建失败: {error}"))?;

    let missing: Vec<(&'static str, &'static str)> = model_file_specs()
        .into_iter()
        .filter(|(_, local)| !file_ready(&dir.join(local)))
        .collect();
    let total_files = model_file_specs().len();
    let already_done = total_files.saturating_sub(missing.len());
    if missing.is_empty() {
        return Ok(());
    }

    let client = reqwest::Client::builder()
        .user_agent(format!("AI-Bulter/{}", env!("CARGO_PKG_VERSION")))
        .connect_timeout(CONNECT_TIMEOUT)
        .build()
        .map_err(|error| format!("下载客户端创建失败: {error}"))?;
    let bases = download_base_urls();

    for (remote, local) in missing {
        let target = dir.join(local);
        let mut last_base = String::new();
        let mut last_error = String::new();
        let mut finished = false;

        for base in &bases {
            let url = format!("{base}/{MODEL_REPO}/resolve/main/{remote}");
            tracing::info!(base = %base, file = remote, "开始下载向量模型文件");
            start_download_progress(progress, remote, already_done);
            match download_file(&client, &url, &target, progress).await {
                Ok(()) => {
                    mark_file_done(progress);
                    finished = true;
                    break;
                }
                Err(detail) => {
                    tracing::warn!(base = %base, file = remote, error = %detail, "该基址下载失败");
                    last_error = detail;
                    last_base = base.clone();
                }
            }
        }

        if !finished {
            finish_download_progress(progress);
            return Err(format!(
                "下载失败：文件 {remote}，基址 {last_base}，原因 {last_error}"
            ));
        }
    }
    Ok(())
}

/// 流式下载到 `<file>.tmp`，完成后 rename；任何失败都清理临时文件。
async fn download_file(
    client: &reqwest::Client,
    url: &str,
    target: &Path,
    progress: &StdMutex<DownloadProgress>,
) -> Result<(), String> {
    let result = stream_to_file(client, url, target, progress).await;
    if result.is_err() {
        let _ = std::fs::remove_file(tmp_path(target));
    }
    result
}

async fn stream_to_file(
    client: &reqwest::Client,
    url: &str,
    target: &Path,
    progress: &StdMutex<DownloadProgress>,
) -> Result<(), String> {
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|error| format!("请求失败: {error}"))?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status()));
    }

    let total_bytes = response.content_length();
    set_download_total_bytes(progress, total_bytes);
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("创建目录失败: {error}"))?;
    }

    let tmp = tmp_path(target);
    let file = std::fs::File::create(&tmp).map_err(|error| format!("创建临时文件失败: {error}"))?;
    let mut writer = std::io::BufWriter::new(file);
    let mut stream = response.bytes_stream();
    let mut downloaded: u64 = 0;
    let mut next_log: u64 = PROGRESS_LOG_BYTES;
    let mut last_reported: u64 = 0;

    while let Some(chunk) = tokio::time::timeout(READ_IDLE_TIMEOUT, stream.next())
        .await
        .map_err(|_| {
            format!(
                "读取响应超时（{} 秒无数据），已切换到下一个下载基址",
                READ_IDLE_TIMEOUT.as_secs()
            )
        })?
    {
        let chunk = chunk.map_err(|error| format!("读取响应失败: {error}"))?;
        std::io::Write::write_all(&mut writer, &chunk)
            .map_err(|error| format!("写入临时文件失败: {error}"))?;
        downloaded += chunk.len() as u64;
        if downloaded - last_reported >= PROGRESS_UPDATE_BYTES {
            add_downloaded_bytes(progress, downloaded - last_reported);
            last_reported = downloaded;
        }
        if downloaded >= next_log {
            tracing::info!(
                downloaded_mb = downloaded / (1024 * 1024),
                total_mb = total_bytes.map(|total| total / (1024 * 1024)),
                "向量模型文件下载中"
            );
            next_log += PROGRESS_LOG_BYTES;
        }
    }

    std::io::Write::flush(&mut writer).map_err(|error| format!("刷新临时文件失败: {error}"))?;
    drop(writer);

    if target.exists() {
        let _ = std::fs::remove_file(target);
    }
    std::fs::rename(&tmp, target).map_err(|error| format!("重命名临时文件失败: {error}"))?;
    add_downloaded_bytes(progress, downloaded - last_reported);
    finish_download_progress(progress);
    tracing::info!(file = %target.display(), bytes = downloaded, "向量模型文件下载完成");
    Ok(())
}

/// 同步加载本地文件为 fastembed 模型；由 `spawn_blocking` 调用。
fn load_local_model(cache_dir: &Path) -> Result<TextEmbedding, String> {
    let dir = model_dir(cache_dir);
    let read_file = |name: &str| {
        std::fs::read(dir.join(name)).map_err(|error| format!("读取 {name} 失败: {error}"))
    };

    let tokenizer_files = TokenizerFiles {
        tokenizer_file: read_file("tokenizer.json")?,
        config_file: read_file("config.json")?,
        special_tokens_map_file: read_file("special_tokens_map.json")?,
        tokenizer_config_file: read_file("tokenizer_config.json")?,
    };
    let model = UserDefinedEmbeddingModel::new(read_file("model.onnx")?, tokenizer_files)
        .with_pooling(Pooling::Mean);
    let intra_threads = std::thread::available_parallelism()
        .map(|value| value.get())
        .unwrap_or(4)
        .min(4);

    TextEmbedding::try_new_from_user_defined(
        model,
        InitOptionsUserDefined::new()
            .with_max_length(MODEL_MAX_LENGTH)
            .with_intra_threads(intra_threads),
    )
    .map_err(|error| error.to_string())
}

/// 测试替身：按字符确定性生成向量，不联网、不加载模型。
#[cfg(test)]
pub struct FakeEmbedder {
    dim: usize,
}

#[cfg(test)]
impl FakeEmbedder {
    pub fn new(dim: usize) -> Self {
        Self { dim }
    }
}

#[cfg(test)]
impl Embedder for FakeEmbedder {
    fn embed(
        &self,
        texts: Vec<String>,
        kind: EmbedKind,
    ) -> Pin<Box<dyn std::future::Future<Output = AppResult<Vec<Vec<f32>>>> + Send + '_>> {
        let vectors = texts
            .iter()
            .map(|text| fake_embedding(&format!("{}{}", kind.prefix(), text), self.dim))
            .collect();
        Box::pin(async move { Ok(vectors) })
    }

    fn status(&self) -> MemoryEmbeddingStatus {
        MemoryEmbeddingStatus {
            state: MemoryEmbeddingState::Ready,
            model: EMBEDDING_MODEL_ID.to_string(),
            dim: self.dim,
            cache_dir: String::new(),
            error: None,
            cache_ready: true,
            phase: MemoryEmbeddingPhase::Idle,
            files_done: model_file_specs().len(),
            files_total: model_file_specs().len(),
            downloaded_bytes: 0,
            total_bytes: 0,
            overall_downloaded_bytes: 0,
            overall_total_bytes: 0,
            overall_percent: 0.0,
            current_file: None,
            percent: 0.0,
            source: MemoryEmbeddingSource::Local,
            provider_config_id: None,
            provider_name: None,
            local_state: MemoryEmbeddingState::Ready,
            local_model: EMBEDDING_MODEL_ID.to_string(),
            local_dim: self.dim,
            local_error: None,
            mismatched_memory_count: 0,
            total_memory_count: 0,
            rebuild: MemoryEmbeddingRebuildStatus::default(),
        }
    }

    fn has_anisotropic_baseline(&self) -> bool {
        // 假向量按文本哈希生成，没有 e5 的公共分量，基线扣减不适用。
        false
    }

    fn ensure_downloaded(
        &self,
    ) -> Pin<Box<dyn std::future::Future<Output = AppResult<()>> + Send + '_>> {
        // 假模型始终「已就绪」，下载是空操作。
        Box::pin(async move { Ok(()) })
    }
}

/// 确定性假向量：字符码对维度累加后归一化，同文本必然得到同向量。
#[cfg(test)]
pub fn fake_embedding(text: &str, dim: usize) -> Vec<f32> {
    if dim == 0 {
        return Vec::new();
    }
    let mut values = vec![0.0_f32; dim];
    for (index, ch) in text.chars().enumerate() {
        let slot = (ch as usize * 31 + index) % dim;
        values[slot] += 1.0;
    }
    normalize_embedding(&mut values);
    values
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::vector::cosine_similarity;

    fn vector_norm(values: &[f32]) -> f32 {
        values.iter().map(|value| value * value).sum::<f32>().sqrt()
    }

    #[test]
    fn embed_kind_prefixes_match_e5_convention() {
        assert_eq!(EmbedKind::Query.prefix(), "query: ");
        assert_eq!(EmbedKind::Passage.prefix(), "passage: ");
    }

    #[test]
    fn download_base_urls_put_configured_endpoint_first() {
        let bases = download_base_urls();
        match std::env::var("HF_ENDPOINT") {
            Ok(endpoint) if !endpoint.trim().is_empty() => {
                let expected = endpoint.trim().trim_end_matches('/');
                assert_eq!(bases.first().map(String::as_str), Some(expected));
                assert!(
                    bases.iter().any(|base| base == FALLBACK_DOWNLOAD_BASE),
                    "配置镜像后仍应保留官方站回退：{bases:?}"
                );
            }
            _ => {
                assert_eq!(bases.first().map(String::as_str), Some(DEFAULT_DOWNLOAD_BASE));
                assert!(bases.iter().any(|base| base == FALLBACK_DOWNLOAD_BASE));
            }
        }
        assert!(bases.iter().all(|base| !base.ends_with('/')));
    }

    #[test]
    fn model_file_specs_cover_onnx_and_tokenizer_files() {
        let specs = model_file_specs();
        assert_eq!(specs.len(), 5);
        assert_eq!(specs[0], ("onnx/model.onnx", "model.onnx"));
        for name in [
            "tokenizer.json",
            "config.json",
            "special_tokens_map.json",
            "tokenizer_config.json",
        ] {
            assert!(
                specs
                    .iter()
                    .any(|(remote, local)| *remote == name && *local == name),
                "缺少文件映射 {name}：{specs:?}"
            );
        }
    }

    #[test]
    fn model_dir_is_named_after_embedding_model() {
        let base = Path::new("cache");
        assert_eq!(model_dir(base), base.join(EMBEDDING_MODEL_ID));
    }

    #[test]
    fn file_ready_requires_existing_non_empty_file() {
        let dir = tempfile::tempdir().expect("临时目录创建失败");
        let empty = dir.path().join("empty.bin");
        std::fs::write(&empty, b"").expect("写入空文件失败");
        assert!(!file_ready(&empty));

        let ready = dir.path().join("ready.bin");
        std::fs::write(&ready, b"abc").expect("写入文件失败");
        assert!(file_ready(&ready));

        assert!(!file_ready(&dir.path().join("missing.bin")));
    }

    #[test]
    fn download_progress_defaults_and_percent() {
        let progress = DownloadProgress::default();
        assert_eq!(progress.downloaded_bytes, 0);
        assert_eq!(progress.total_bytes, 0);
        assert!(progress.current_file.is_none());

        assert_eq!(download_percent(0, 0), 0.0);
        assert_eq!(download_percent(0, 100), 0.0);
        assert!((download_percent(50, 200) - 25.0).abs() < f64::EPSILON);
        assert!((download_percent(300, 200) - 150.0).abs() < f64::EPSILON);
    }

    #[test]
    fn download_progress_helpers_track_and_clear_bytes() {
        let progress = StdMutex::new(DownloadProgress::default());
        start_download_progress(&progress, "onnx/model.onnx", 0);
        set_download_total_bytes(&progress, Some(4 * PROGRESS_UPDATE_BYTES));
        add_downloaded_bytes(&progress, PROGRESS_UPDATE_BYTES);
        {
            let guard = lock_progress(&progress);
            assert_eq!(guard.current_file.as_deref(), Some("onnx/model.onnx"));
            assert_eq!(guard.total_bytes, 4 * PROGRESS_UPDATE_BYTES);
            assert_eq!(guard.downloaded_bytes, PROGRESS_UPDATE_BYTES);
        }

        finish_download_progress(&progress);
        let guard = lock_progress(&progress);
        assert!(guard.current_file.is_none());
        assert_eq!(guard.downloaded_bytes, 0);
        assert_eq!(guard.total_bytes, 0);
    }

    #[tokio::test]
    async fn fake_embedder_returns_expected_count_and_dimension() {
        let embedder = FakeEmbedder::new(16);
        let vectors = embedder
            .embed(
                vec!["用户对花生过敏".to_string(), "用户喜欢简洁回答".to_string()],
                EmbedKind::Passage,
            )
            .await
            .expect("假模型推理应成功");

        assert_eq!(vectors.len(), 2);
        for values in &vectors {
            assert_eq!(values.len(), 16);
            assert!((vector_norm(values) - 1.0).abs() < 1e-5);
        }

        let status = embedder.status();
        assert_eq!(status.state, MemoryEmbeddingState::Ready);
        assert_eq!(status.dim, 16);
        assert_eq!(status.model, EMBEDDING_MODEL_ID);
    }

    #[tokio::test]
    async fn fake_embedder_same_text_has_high_similarity() {
        let embedder = FakeEmbedder::new(32);
        let first = embedder
            .embed(vec!["用户对花生过敏".to_string()], EmbedKind::Passage)
            .await
            .expect("假模型推理应成功");
        let second = embedder
            .embed(vec!["用户对花生过敏".to_string()], EmbedKind::Passage)
            .await
            .expect("假模型推理应成功");

        let similarity = cosine_similarity(&first[0], &second[0]);
        assert!(similarity > 0.99, "相同文本相似度应接近 1，实际 {similarity}");
    }

    #[test]
    fn local_embedder_uses_data_dir_models_fastembed_by_default() {
        if std::env::var_os("FASTEMBED_CACHE_DIR").is_some() {
            // 环境变量会覆盖默认路径，测试并发下无法安全改写，跳过。
            return;
        }
        let data_dir = tempfile::tempdir().expect("临时目录创建失败");
        let embedder = LocalEmbedder::new(data_dir.path());

        assert_eq!(
            embedder.cache_dir(),
            std::path::absolute(data_dir.path().join("models").join("fastembed"))
                .expect("绝对路径转换失败")
        );
        assert!(embedder.cache_dir().exists());
        let status = embedder.status();
        assert_eq!(status.state, MemoryEmbeddingState::NotLoaded);
        assert_eq!(status.dim, EMBEDDING_DIM);
        assert_eq!(status.model, EMBEDDING_MODEL_ID);
        assert!(status.error.is_none());
        assert_eq!(status.downloaded_bytes, 0);
        assert_eq!(status.total_bytes, 0);
        assert!(status.current_file.is_none());
        assert_eq!(status.percent, 0.0);
    }

    #[test]
    fn import_copies_required_files_from_directory() {
        let source = tempfile::tempdir().expect("源目录创建失败");
        // 模拟 HuggingFace 仓库结构：onnx/ 子目录 + 根目录若干 json + 无关文件。
        std::fs::create_dir_all(source.path().join("onnx")).unwrap();
        std::fs::write(source.path().join("onnx/model.onnx"), b"onnx-bytes").unwrap();
        for name in [
            "tokenizer.json",
            "config.json",
            "special_tokens_map.json",
            "tokenizer_config.json",
        ] {
            std::fs::write(source.path().join(name), b"json-bytes").unwrap();
        }
        std::fs::write(source.path().join("README.md"), b"ignore me").unwrap();

        let data_dir = tempfile::tempdir().expect("目标目录创建失败");
        let embedder = LocalEmbedder::new(data_dir.path());
        let copied = embedder
            .import_model_from(source.path())
            .expect("目录导入应成功");

        assert_eq!(copied.len(), 5);
        let dir = model_dir(&embedder.cache_dir());
        for name in [
            "model.onnx",
            "tokenizer.json",
            "config.json",
            "special_tokens_map.json",
            "tokenizer_config.json",
        ] {
            let path = dir.join(name);
            assert!(path.is_file(), "{name} 应已导入");
            assert!(std::fs::metadata(&path).unwrap().len() > 0, "{name} 不应为空");
        }
        // 无关文件不导入；导入后缓存完整。
        assert!(!dir.join("README.md").exists());
        assert!(embedder.missing_model_detail().is_none(), "导入后不应再报缺失");
    }

    #[test]
    fn import_rejects_incomplete_directory() {
        let source = tempfile::tempdir().expect("源目录创建失败");
        // 只给一个文件：必须报错且不落盘，避免留下半套模型。
        std::fs::write(source.path().join("tokenizer.json"), b"{}").unwrap();

        let data_dir = tempfile::tempdir().expect("目标目录创建失败");
        let embedder = LocalEmbedder::new(data_dir.path());
        let error = embedder
            .import_model_from(source.path())
            .expect_err("缺文件时应报错");
        let message = error.to_string();
        assert!(message.contains("model.onnx"), "应指出缺失文件：{message}");

        let dir = model_dir(&embedder.cache_dir());
        let produced = std::fs::read_dir(&dir)
            .map(|entries| entries.count())
            .unwrap_or(0);
        assert_eq!(produced, 0, "缺文件时不应写入任何内容");
    }

    #[test]
    fn missing_model_detail_lists_files_without_downloading() {        let data_dir = tempfile::tempdir().expect("临时目录创建失败");
        let embedder = LocalEmbedder::new(data_dir.path());

        // 缓存目录刚建好、一个模型文件都没有：应报「尚未下载」并列缺失文件。
        let detail = embedder
            .missing_model_detail()
            .expect("空缓存目录应报告缺失文件");
        assert!(detail.contains("尚未下载"), "实际文案：{detail}");
        assert!(detail.contains("model.onnx"), "应列出缺失的模型文件：{detail}");

        // 关键：只做检查，不产生任何下载副作用——缓存目录仍为空。
        let dir = model_dir(&embedder.cache_dir());
        let produced = std::fs::read_dir(&dir)
            .map(|entries| entries.count())
            .unwrap_or(0);
        assert_eq!(produced, 0, "检查缺失文件不应写入或下载任何内容");
    }

    #[tokio::test]
    async fn embed_without_cached_model_fails_without_downloading() {
        let data_dir = tempfile::tempdir().expect("临时目录创建失败");
        let embedder = LocalEmbedder::new(data_dir.path());

        let error = embedder
            .embed(vec!["hello".to_string()], EmbedKind::Query)
            .await
            .expect_err("模型未缓存时 embed 必须失败");
        let message = error.to_string();
        assert!(
            message.contains("尚未下载"),
            "错误文案应提示尚未下载，实际：{message}"
        );

        // 缓存目录保持为空：对话路径不再触发下载。
        let dir = model_dir(&embedder.cache_dir());
        let produced = std::fs::read_dir(&dir)
            .map(|entries| entries.count())
            .unwrap_or(0);
        assert_eq!(produced, 0, "对话路径不应触发任何模型文件下载");
    }
}
