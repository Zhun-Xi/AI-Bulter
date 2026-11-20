//! 模型 provider 抽象：上层只依赖 `ChatProvider`，不关心具体厂商协议。

use std::future::Future;
use std::pin::Pin;

use futures_util::stream::BoxStream;

use crate::error::AppResult;
use crate::store::models::ChatRole;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ChatMessage {
    pub role: ChatRole,
    pub content: String,
}

#[derive(Debug, Clone)]
pub struct ChatRequest {
    pub model: String,
    pub messages: Vec<ChatMessage>,
    pub temperature: f64,
    pub max_tokens: Option<i64>,
    pub stream: bool,
}

/// 流式增量：每次产出一段文本。
pub type ChatTokenStream = BoxStream<'static, AppResult<String>>;

pub trait ChatProvider: Send + Sync {
    fn provider_id(&self) -> &'static str;

    fn send_stream(
        &self,
        request: ChatRequest,
    ) -> Pin<Box<dyn Future<Output = AppResult<ChatTokenStream>> + Send + '_>>;

    fn send_once(
        &self,
        request: ChatRequest,
    ) -> Pin<Box<dyn Future<Output = AppResult<String>> + Send + '_>>;
}
