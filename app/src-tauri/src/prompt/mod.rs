//! 系统提示词装配：把各来源贡献的段落按段序拼成一条 system 文本。
//!
//! 这里是**唯一**知道段落顺序的地方。工具侧只声明自己有哪些段落、什么时候该出现，
//! 装配侧只负责排序与拼接，不关心任何段落的具体内容。
//!
//! 约束：输出仍是**一条** system 消息。`llm::compaction` 的 `leading_system_count`
//! 与摘要压缩都假定「前导 system 连续且位于开头」，拆成多条会破坏这些前提。

pub mod assembly;
pub mod persona;
pub mod section;

pub use assembly::{McpInstructions, PromptContext, PromptInputs, render_system_prompt};
