//! 模型接入层：provider 抽象、OpenAI 兼容 SSE、提示词装配与钥匙串。

pub mod compaction;
pub mod context_budget;
pub mod extra_params;
pub mod openai_compatible;
pub mod prompt_builder;
pub mod provider;
pub mod reasoning;
pub mod secret_store;
pub mod stream_event;
