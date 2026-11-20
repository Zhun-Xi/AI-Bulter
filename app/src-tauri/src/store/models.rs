//! 对外 DTO。所有类型走 `serde(rename_all = "camelCase")`，与前端 TypeScript 类型一一对应。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChatRole {
    User,
    Assistant,
    Tool,
    System,
}

impl ChatRole {
    pub const fn as_str(self) -> &'static str {
        match self {
            ChatRole::User => "user",
            ChatRole::Assistant => "assistant",
            ChatRole::Tool => "tool",
            ChatRole::System => "system",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "user" => Some(ChatRole::User),
            "assistant" => Some(ChatRole::Assistant),
            "tool" => Some(ChatRole::Tool),
            "system" => Some(ChatRole::System),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NodeStatus {
    Complete,
    Streaming,
    Interrupted,
    Error,
}

impl NodeStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            NodeStatus::Complete => "complete",
            NodeStatus::Streaming => "streaming",
            NodeStatus::Interrupted => "interrupted",
            NodeStatus::Error => "error",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "complete" => Some(NodeStatus::Complete),
            "streaming" => Some(NodeStatus::Streaming),
            "interrupted" => Some(NodeStatus::Interrupted),
            "error" => Some(NodeStatus::Error),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeOrigin {
    Generated,
    EditedCopy,
    Copied,
    Regenerated,
}

impl NodeOrigin {
    pub const fn as_str(self) -> &'static str {
        match self {
            NodeOrigin::Generated => "generated",
            NodeOrigin::EditedCopy => "edited_copy",
            NodeOrigin::Copied => "copied",
            NodeOrigin::Regenerated => "regenerated",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "generated" => Some(NodeOrigin::Generated),
            "edited_copy" => Some(NodeOrigin::EditedCopy),
            "copied" => Some(NodeOrigin::Copied),
            "regenerated" => Some(NodeOrigin::Regenerated),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallPreview {
    pub id: String,
    pub name: String,
    pub arguments_json: String,
    pub result_preview: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationNode {
    pub id: String,
    pub conversation_id: String,
    pub parent_id: Option<String>,
    pub role: ChatRole,
    pub content: String,
    pub status: NodeStatus,
    pub origin: NodeOrigin,
    pub copied_from_node_id: Option<String>,
    pub tool_calls: Vec<ToolCallPreview>,
    /// 生成失败时的可读错误，持久化后重启仍可展示（由 `generation_meta.error` 派生）。
    pub error_message: Option<String>,
    /// 仅内部使用（记录失败原因等），不随 IPC 暴露给前端。
    #[serde(skip)]
    pub generation_meta: serde_json::Value,
    pub created_at: i64,
    pub updated_at: i64,
    pub seq: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSummary {
    pub id: String,
    pub title: String,
    pub is_pinned: bool,
    pub is_temp: bool,
    pub preview: String,
    /// 会话是否已有消息，由后端统一判定，前端不再自行推导。
    pub has_messages: bool,
    pub last_message_at: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSnapshot {
    pub conversation: ConversationSummary,
    pub nodes: Vec<ConversationNode>,
    pub active_node_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelConfigView {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub model: String,
    pub temperature: f64,
    pub max_tokens: Option<i64>,
    pub is_default: bool,
    pub has_api_key: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelConfigInput {
    pub id: Option<String>,
    pub name: String,
    pub base_url: String,
    pub model: String,
    /// `None` 表示不改动已有 Key；新建配置时可为空，但测试与对话会报未配置。
    pub api_key: Option<String>,
    pub temperature: Option<f64>,
    pub max_tokens: Option<i64>,
    pub is_default: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestModelResult {
    pub ok: bool,
    pub message: String,
    pub latency_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppMeta {
    pub version: String,
    pub data_dir: String,
    pub platform: String,
}

/// 会话列表预览文本：压平换行并按字符截断，避免截断到半个 UTF-8 字符。
pub fn shorten_preview(text: &str) -> String {
    let flattened = text.split_whitespace().collect::<Vec<_>>().join(" ");
    flatten_and_truncate(&flattened, 80)
}

fn flatten_and_truncate(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    text.chars().take(max_chars).collect::<String>() + "…"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_dto_serializes_with_camel_case_and_snake_origin() {
        let node = ConversationNode {
            id: "n1".into(),
            conversation_id: "c1".into(),
            parent_id: None,
            role: ChatRole::Assistant,
            content: "hi".into(),
            status: NodeStatus::Complete,
            origin: NodeOrigin::EditedCopy,
            copied_from_node_id: Some("n0".into()),
            tool_calls: vec![],
            error_message: None,
            generation_meta: serde_json::json!({}),
            created_at: 1,
            updated_at: 2,
            seq: 1,
        };
        let value = serde_json::to_value(&node).expect("序列化失败");
        assert_eq!(value["conversationId"], "c1");
        assert_eq!(value["copiedFromNodeId"], "n0");
        assert_eq!(value["origin"], "edited_copy");
        assert_eq!(value["role"], "assistant");
        assert!(value.get("generationMeta").is_none());
    }

    #[test]
    fn shorten_preview_flattens_and_truncates() {
        let text = "第一行\n第二行\t第三行";
        assert_eq!(shorten_preview(text), "第一行 第二行 第三行");
        let long = "字".repeat(100);
        let shortened = shorten_preview(&long);
        assert_eq!(shortened.chars().count(), 81);
        assert!(shortened.ends_with('…'));
    }
}
