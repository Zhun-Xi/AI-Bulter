//! 模型 provider 抽象：上层只依赖 `ChatProvider`，不关心具体厂商协议。

use std::future::Future;
use std::pin::Pin;

use futures_util::stream::BoxStream;

use crate::error::AppResult;
use crate::store::models::ChatRole;

use super::reasoning::ReasoningParams;

/// 模型返回的完整工具调用，`arguments` 为原始 JSON 文本。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ProviderToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct ChatMessage {
    pub role: ChatRole,
    /// assistant 仅调用工具时为 `None`。
    pub content: Option<String>,
    /// 随本条消息发送的图片/视频；为空时 `content` 走纯文本路径。
    /// 只存在于单次请求中，不随节点落库。
    #[serde(default)]
    pub media: Vec<ChatMessageMedia>,
    pub tool_calls: Option<Vec<ProviderToolCall>>,
    /// `role = tool` 时指向对应的工具调用。
    pub tool_call_id: Option<String>,
}

/// 多模态消息里的一个媒体载荷。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageMedia {
    /// `image` / `video`。
    pub kind: String,
    pub mime_type: String,
    /// 原始字节的 base64 编码，不含 data URI 前缀。
    pub data_base64: String,
}

/// 暴露给模型的工具定义。
#[derive(Debug, Clone, PartialEq)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    pub parameters: serde_json::Value,
}

#[derive(Debug, Clone)]
pub struct ChatRequest {
    pub model: String,
    pub messages: Vec<ChatMessage>,
    pub temperature: f64,
    pub max_tokens: Option<i64>,
    pub stream: bool,
    pub tools: Option<Vec<ToolSpec>>,
    /// `"auto"` / `"none"` / 指定函数名。
    pub tool_choice: Option<String>,
    /// 厂商方言的思考参数；`None` 表示不发送。
    pub reasoning: Option<ReasoningParams>,
    /// 用户追加的请求体字段；已排除保留键。
    pub extra_params: serde_json::Map<String, serde_json::Value>,
}

/// provider 流事件：文本增量、工具调用分片、流完成。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProviderEvent {
    TextDelta(String),
    /// 思考/推理增量；与正文分开累积，不进入最终回答。
    ReasoningDelta(String),
    ToolCallDelta {
        index: usize,
        id: Option<String>,
        name: Option<String>,
        arguments_fragment: Option<String>,
    },
    /// 流结束前产出且仅产出一次。
    Completed {
        finish_reason: Option<String>,
    },
}

pub type ChatEventStream = BoxStream<'static, AppResult<ProviderEvent>>;

pub trait ChatProvider: Send + Sync {
    fn provider_id(&self) -> &'static str;

    fn send_stream(
        &self,
        request: ChatRequest,
    ) -> Pin<Box<dyn Future<Output = AppResult<ChatEventStream>> + Send + '_>>;

    fn send_once(
        &self,
        request: ChatRequest,
    ) -> Pin<Box<dyn Future<Output = AppResult<String>> + Send + '_>>;
}
