//! Agent 内核：主循环、审批注册表、思考摘要、流式意图解析与过程摘要呈现。
//!
//! 工具的一切（定义、注册、审批声明、执行、提示词段落）都在 `crate::tools`；
//! 本层只保留轮次控制、流式时序与落库顺序。

pub mod agent_loop;
pub mod approval_registry;
pub mod intent_prefix;
pub mod summary_presentation;
pub mod thinking_summary;
pub mod title_generator;
pub mod tool_assembly;
