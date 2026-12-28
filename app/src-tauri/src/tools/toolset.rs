//! 统一工具集抽象：所有来源（内置能力、外部 MCP 服务器、脚本插件）对组装层只暴露这一层。
//!
//! 组装器只关心「一个工具集有哪些工具、贡献哪些提示词段落」；
//! 工具集内部怎么存、怎么连、怎么解释执行，由各来源管理器自己屏蔽。

use crate::prompt::section::PromptSection;
use crate::tools::definition::{ToolDefinition, ToolOrigin};

/// 一个完整的工具集：一组工具 + 工具集自身的提示词段落。
pub struct ToolSet {
    /// 工具集条目 id（对应 `plugins` 表的 `id`，也是组内工具的 `server_id`）。
    pub id: String,
    pub origin: ToolOrigin,
    pub tools: Vec<ToolDefinition>,
    pub prompt_sections: Vec<PromptSection>,
}
