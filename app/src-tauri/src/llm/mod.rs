//! 模型接入层：provider 抽象、OpenAI 兼容 SSE、提示词装配与钥匙串。

pub mod compaction;
pub mod context_budget;
pub mod extra_params;
pub mod openai_compatible;
pub mod prompt_builder;
pub mod provider;
pub mod reasoning;
pub mod responses_api;
pub mod secret_store;
pub mod stream_event;

use crate::error::{AppError, AppResult};

use openai_compatible::OpenAiCompatibleProvider;
use provider::ChatProvider;
use responses_api::ResponsesProvider;

/// 支持的协议格式：`chat` → `chat/completions`，`responses` → `/responses`。
pub const ALL_API_FORMATS: [&str; 2] = ["chat", "responses"];

/// 按配置里的 `api_format` 构造对应协议的 provider。
///
/// 新增协议只需在这里加一个分支，调用方不必感知具体实现。
pub fn create_provider(
    api_format: &str,
    base_url: impl Into<String>,
    api_key: impl Into<String>,
) -> AppResult<Box<dyn ChatProvider>> {
    match api_format.trim().to_ascii_lowercase().as_str() {
        "chat" => Ok(Box::new(OpenAiCompatibleProvider::new(base_url, api_key)?)),
        "responses" => Ok(Box::new(ResponsesProvider::new(base_url, api_key)?)),
        other => Err(AppError::InvalidInput(format!(
            "不支持的 API 格式：{other}"
        ))),
    }
}
