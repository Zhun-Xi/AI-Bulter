//! 阶段三预留：所有外部信息进入系统的唯一形态。
//!
//! 本阶段只定义类型与 trait，不实现业务逻辑。对话只是其中一个 `source_id`，
//! QQ、文档、插件渠道后续都产出同样的 `IngestEnvelope`。

use serde::{Deserialize, Serialize};

pub mod document;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestAttachment {
    pub name: String,
    pub mime_type: Option<String>,
    /// 已落盘后的相对路径（阶段三填充）。
    pub stored_path: Option<String>,
    pub size_bytes: Option<u64>,
}

/// 渠道自行声明这批信息如何处理。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum IngestProcessing {
    /// 使用核心抽取提示词，`profile` 为渠道附加的提示片段。
    CoreExtract { profile: Option<String> },
    /// 渠道自行抽取后提交，核心只负责统一 Schema 校验与入库。
    PreExtracted { memories: Vec<MemoryDraft> },
    /// 只保存原始依据，不产生记忆。
    ArchiveOnly,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestEnvelope {
    /// "dialog" / "qq" / "document" / "plugin.xxx"
    pub source_id: String,
    pub channel_instance: String,
    /// 来源侧消息 ID，用于幂等。
    pub message_id: String,
    pub sender: Option<String>,
    pub content: String,
    pub attachments: Vec<IngestAttachment>,
    pub occurred_at: i64,
    pub raw_meta: serde_json::Value,
    pub processing: IngestProcessing,
}

/// 记忆草稿的最小定义；阶段二接入记忆库时补全字段。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryDraft {
    pub content: String,
    pub source_hint: Option<String>,
}

pub trait IngestChannel: Send + Sync {
    fn source_id(&self) -> &str;
    fn start(&self, sink: Box<dyn Fn(IngestEnvelope) + Send + Sync>) -> anyhow::Result<()>;
    fn stop(&self) -> anyhow::Result<()>;
}
