//! 记忆模块对外 DTO。所有类型走 `serde(rename_all = "camelCase")`，与前端 TypeScript 类型一一对应。
//!
//! 本文件只定义数据结构与枚举映射，不包含任何业务规则。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryCategory {
    Profile,
    Preference,
    Plan,
    Procedure,
    Fact,
    Other,
}

impl MemoryCategory {
    pub const fn as_str(self) -> &'static str {
        match self {
            MemoryCategory::Profile => "profile",
            MemoryCategory::Preference => "preference",
            MemoryCategory::Plan => "plan",
            MemoryCategory::Procedure => "procedure",
            MemoryCategory::Fact => "fact",
            MemoryCategory::Other => "other",
        }
    }

    /// 未知分类返回 `None`，映射为 `Other` 由上层决定。
    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "profile" => Some(MemoryCategory::Profile),
            "preference" => Some(MemoryCategory::Preference),
            "plan" => Some(MemoryCategory::Plan),
            "procedure" => Some(MemoryCategory::Procedure),
            "fact" => Some(MemoryCategory::Fact),
            "other" => Some(MemoryCategory::Other),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemorySource {
    Dialog,
    Document,
    Manual,
    Agent,
}

impl MemorySource {
    pub const fn as_str(self) -> &'static str {
        match self {
            MemorySource::Dialog => "dialog",
            MemorySource::Document => "document",
            MemorySource::Manual => "manual",
            MemorySource::Agent => "agent",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "dialog" => Some(MemorySource::Dialog),
            "document" => Some(MemorySource::Document),
            "manual" => Some(MemorySource::Manual),
            "agent" => Some(MemorySource::Agent),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryStatus {
    Active,
    Archived,
}

impl MemoryStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            MemoryStatus::Active => "active",
            MemoryStatus::Archived => "archived",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "active" => Some(MemoryStatus::Active),
            "archived" => Some(MemoryStatus::Archived),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum MemoryHistoryEvent {
    Add,
    Update,
    Delete,
    /// 归档：记忆从活跃转为归档。
    Archive,
    /// 恢复：记忆从归档转回活跃。
    Restore,
}

impl MemoryHistoryEvent {
    pub const fn as_str(self) -> &'static str {
        match self {
            MemoryHistoryEvent::Add => "ADD",
            MemoryHistoryEvent::Update => "UPDATE",
            MemoryHistoryEvent::Delete => "DELETE",
            MemoryHistoryEvent::Archive => "ARCHIVE",
            MemoryHistoryEvent::Restore => "RESTORE",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "ADD" => Some(MemoryHistoryEvent::Add),
            "UPDATE" => Some(MemoryHistoryEvent::Update),
            "DELETE" => Some(MemoryHistoryEvent::Delete),
            "ARCHIVE" => Some(MemoryHistoryEvent::Archive),
            "RESTORE" => Some(MemoryHistoryEvent::Restore),
            _ => None,
        }
    }
}

/// 记忆摘要中的证据引用，只包含展示所需字段。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEvidenceRef {
    pub evidence_id: String,
    pub dir: String,
    pub prompt_excerpt: String,
    pub files: Vec<String>,
    pub status: MemoryStatus,
    pub created_at: i64,
}

/// 证据详情：在摘要基础上补充 `用户提示词.md` 全文。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEvidenceDetail {
    pub evidence_id: String,
    pub dir: String,
    pub prompt_excerpt: String,
    pub files: Vec<String>,
    pub status: MemoryStatus,
    pub created_at: i64,
    pub user_prompt: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRecord {
    pub id: String,
    pub content: String,
    pub category: MemoryCategory,
    pub source: MemorySource,
    pub source_conversation_id: Option<String>,
    pub source_conversation_title: Option<String>,
    pub source_node_id: Option<String>,
    pub source_excerpt: Option<String>,
    pub status: MemoryStatus,
    pub evidence: Vec<MemoryEvidenceRef>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySearchHit {
    pub memory: MemoryRecord,
    pub score: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryHistoryEntry {
    pub id: String,
    pub memory_id: String,
    pub event: MemoryHistoryEvent,
    pub old_content: Option<String>,
    pub new_content: Option<String>,
    pub source: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryDetail {
    pub memory: MemoryRecord,
    pub history: Vec<MemoryHistoryEntry>,
    pub evidence: Vec<MemoryEvidenceDetail>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryStats {
    pub total: i64,
    pub active: i64,
    pub archived: i64,
    pub added_this_week: i64,
    pub last_updated_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySettings {
    pub auto_recall_enabled: bool,
    /// 原始依据保存策略：`all` 全存、`none` 全不存、`ai` 由模型按 `saveEvidence` 决定。
    pub evidence_policy: MemoryEvidencePolicy,
}

/// 原始依据保存策略。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryEvidencePolicy {
    /// 每次写入都保存用户提示词与被引用附件。
    All,
    /// 从不保存原始依据。
    None,
    /// 由模型通过 `saveEvidence` 参数决定。
    Ai,
}

impl MemoryEvidencePolicy {
    pub const fn as_str(self) -> &'static str {
        match self {
            MemoryEvidencePolicy::All => "all",
            MemoryEvidencePolicy::None => "none",
            MemoryEvidencePolicy::Ai => "ai",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "all" => Some(MemoryEvidencePolicy::All),
            "none" => Some(MemoryEvidencePolicy::None),
            "ai" => Some(MemoryEvidencePolicy::Ai),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MemoryEmbeddingSource {
    #[default]
    Local,
    Remote,
}

impl MemoryEmbeddingSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            MemoryEmbeddingSource::Local => "local",
            MemoryEmbeddingSource::Remote => "remote",
        }
    }

    pub fn from_str(value: &str) -> Option<Self> {
        match value.trim() {
            "local" => Some(MemoryEmbeddingSource::Local),
            "remote" => Some(MemoryEmbeddingSource::Remote),
            _ => None,
        }
    }
}

/// 记忆词嵌入模型配置：本地内置模型，或已配置服务商的远程 `/embeddings` 模型。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEmbeddingConfig {
    #[serde(default)]
    pub source: MemoryEmbeddingSource,
    #[serde(default)]
    pub model_config_id: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MemoryEmbeddingRebuildState {
    #[default]
    Idle,
    Running,
    Completed,
    Failed,
}

/// 切换模型后重建历史记忆向量的进度快照（仅驻留内存）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEmbeddingRebuildStatus {
    #[serde(default)]
    pub state: MemoryEmbeddingRebuildState,
    #[serde(default)]
    pub processed: usize,
    #[serde(default)]
    pub total: usize,
    #[serde(default)]
    pub error: Option<String>,
}

/// 测试词嵌入模型连通性与维度的返回结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestMemoryEmbeddingResult {
    pub ok: bool,
    pub message: String,
    pub latency_ms: u64,
    pub dim: Option<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MemoryEmbeddingState {
    NotLoaded,
    Loading,
    Ready,
    Failed,
}

impl MemoryEmbeddingState {
    pub const fn as_str(self) -> &'static str {
        match self {
            MemoryEmbeddingState::NotLoaded => "notLoaded",
            MemoryEmbeddingState::Loading => "loading",
            MemoryEmbeddingState::Ready => "ready",
            MemoryEmbeddingState::Failed => "failed",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEmbeddingStatus {
    pub state: MemoryEmbeddingState,
    pub model: String,
    pub dim: usize,
    pub cache_dir: String,
    pub error: Option<String>,
    /// 模型文件是否已全部缓存在本地（用于区分「需要下载 465MB」与「点一下即可加载」）。
    #[serde(default)]
    pub cache_ready: bool,
    /// 当前阶段：`idle` 空闲、`downloading` 下载文件、`loading` 构建 ONNX 会话。
    #[serde(default)]
    pub phase: MemoryEmbeddingPhase,
    /// 已下载文件数 / 总文件数；用于展示「第 i/5 个文件」。
    #[serde(default)]
    pub files_done: usize,
    #[serde(default)]
    pub files_total: usize,
    #[serde(default)]
    pub downloaded_bytes: u64,
    #[serde(default)]
    pub total_bytes: u64,
    #[serde(default)]
    pub current_file: Option<String>,
    /// 当前文件进度百分比 0–100；`phase=loading` 或空闲时为 0。
    #[serde(default)]
    pub percent: f64,
    /// 本次下载会话累计已下载字节（跨文件）。
    #[serde(default)]
    pub overall_downloaded_bytes: u64,
    /// 本次下载会话需要下载的总字节。
    #[serde(default)]
    pub overall_total_bytes: u64,
    /// 总进度百分比 0–100；跨文件单调递增，UI 应使用它而不是 `percent`。
    #[serde(default)]
    pub overall_percent: f64,
    /// 当前生效的记忆模型来源：本地内置或在线服务商。
    #[serde(default)]
    pub source: MemoryEmbeddingSource,
    /// 在线来源时绑定的服务商配置 id。
    #[serde(default)]
    pub provider_config_id: Option<String>,
    /// 在线来源时绑定的服务商显示名。
    #[serde(default)]
    pub provider_name: Option<String>,
    /// 本地模型自身的真实状态（切到在线模型时仍可在来源渠道看到本地状态）。
    #[serde(default = "default_local_embedding_state")]
    pub local_state: MemoryEmbeddingState,
    /// 本地内置模型标识。
    #[serde(default)]
    pub local_model: String,
    /// 本地内置模型维度。
    #[serde(default)]
    pub local_dim: usize,
    /// 本地内置模型最近一次失败原因。
    #[serde(default)]
    pub local_error: Option<String>,
    /// 与当前生效模型不匹配的既有记忆条数（切换模型后需重建向量）。
    #[serde(default)]
    pub mismatched_memory_count: i64,
    /// 记忆总条数。
    #[serde(default)]
    pub total_memory_count: i64,
    /// 向量重建任务进度。
    #[serde(default)]
    pub rebuild: MemoryEmbeddingRebuildStatus,
}

fn default_local_embedding_state() -> MemoryEmbeddingState {
    MemoryEmbeddingState::NotLoaded
}

/// 向量模型当前阶段；与 `state` 正交：`loading` 状态里还要区分下载与构建。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MemoryEmbeddingPhase {
    #[default]
    Idle,
    Downloading,
    Loading,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceCleanupItem {
    pub id: String,
    pub evidence_id: String,
    pub prompt_excerpt: String,
    pub file_names: Vec<String>,
    pub memory_count: i64,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryListResult {
    pub items: Vec<MemoryRecord>,
    pub total: i64,
}

/// 本轮工具执行所需的用户消息上下文；由 Agent 循环提供，不从模型参数读取。
#[derive(Debug, Clone)]
pub struct MemoryTurnContext {
    pub conversation_id: String,
    pub user_node_id: Option<String>,
    pub user_content: String,
    pub attachments: Vec<crate::store::models::ConversationAttachment>,
}
