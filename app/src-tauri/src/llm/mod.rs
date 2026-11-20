//! 模型接入层：provider 抽象、OpenAI 兼容 SSE、提示词装配与钥匙串。

pub mod openai_compatible;
pub mod prompt_builder;
pub mod provider;
pub mod secret_store;
pub mod stream_event;
