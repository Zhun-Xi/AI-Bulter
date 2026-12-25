//! 系统提示词装配入口。
//!
//! 各来源（身份约定、内置 provider、外部 MCP instructions）只贡献段落；
//! 本模块负责收集、排序、求值与拼接。

use crate::prompt::persona;
use crate::prompt::section::{
    ORDER_DATE, ORDER_IDENTITY, ORDER_MCP_SERVERS, ORDER_TOOL_CONVENTIONS,
    ORDER_TOOL_MEMORY_DISABLED, PromptSection, render_sections,
};
use crate::tools::{BuiltinProvider, VisibleTools};

/// 装配一次 system 提示词所需的全部输入。
pub struct PromptInputs<'a> {
    /// 本轮可见工具集；段落门控的唯一依据。
    pub visible: &'a VisibleTools,
    /// 当前本地日期，形如 `2026-12-23`。
    pub date: &'a str,
    /// 当前本地星期，形如 `周三`。
    pub weekday: &'a str,
    /// 外部 MCP 服务器自述的 instructions；已按服务器归属并限长。
    pub mcp_instructions: &'a [McpInstructions],
}

/// 一个 MCP 服务器贡献的 instructions。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpInstructions {
    /// 服务器命名空间（内部短名），用于段落名与归属标注。
    pub server_name: String,
    pub text: String,
}

/// 一次生成所需的提示词上下文：可见工具集 + 外部 MCP 自述说明。
///
/// 生产链路由 `agent` 层从本轮注册表与已连接服务器收集后传入；
/// 测试与不关心工具细节的调用方可用 `from_memory_enabled` 走旧的二元语义。
#[derive(Debug, Clone, Default)]
pub struct PromptContext {
    pub visible: VisibleTools,
    pub mcp_instructions: Vec<McpInstructions>,
}

impl PromptContext {
    /// 只按「记忆是否启用」构造：等价于假定六件记忆工具全在。
    pub fn from_memory_enabled(memory_enabled: bool) -> Self {
        let visible = if memory_enabled {
            VisibleTools::default().with_memory_tools()
        } else {
            VisibleTools::default()
        };
        Self {
            visible,
            mcp_instructions: Vec::new(),
        }
    }
}

/// 拼接本次请求的 system 文本。
///
/// 输出恒为一条字符串，仍由调用方作为**一条** system 消息发出：
/// `llm::compaction` 的 `leading_system_count` 与摘要压缩都假定前导 system 连续。
pub fn render_system_prompt(inputs: &PromptInputs<'_>) -> String {
    let date_text = persona::date_line(inputs.date, inputs.weekday);
    let mut sections: Vec<PromptSection> = vec![
        PromptSection::constant("identity", ORDER_IDENTITY, persona::DEFAULT_SYSTEM_PROMPT),
        PromptSection::constant("date", ORDER_DATE, date_text),
        // 恒常出现：改造前 `TOOL_USAGE_PROMPT` 就是无条件拼接的，
        // 纯文本对话下它只是一段不触发的行为约束。提示词只拆不改，因此不设门控。
        PromptSection::constant(
            "tool:conventions",
            ORDER_TOOL_CONVENTIONS,
            persona::TOOL_USAGE_PROMPT,
        ),
        PromptSection::when(
            "tool:memory:disabled",
            ORDER_TOOL_MEMORY_DISABLED,
            persona::MEMORY_DISABLED_PROMPT,
            |visible| !visible.has_provider(BuiltinProvider::Memory),
        ),
    ];

    // 内置 provider 自己的段落：是否出场由各 provider 依据可见工具集决定。
    sections.extend(crate::tools::builtin::prompt_sections());

    // 外部 MCP instructions：段落名带服务器归属，禁止插值。
    for (index, instructions) in inputs.mcp_instructions.iter().enumerate() {
        sections.push(
            PromptSection::constant(
                format!("mcp:{}:{}", instructions.server_name, index),
                ORDER_MCP_SERVERS + index as i32,
                instructions.text.clone(),
            )
            .without_interpolation(),
        );
    }

    let refs: Vec<&PromptSection> = sections.iter().collect();
    render_sections(&refs, inputs.visible)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::{ToolDefinition, ToolOrigin, ToolRegistry};

    #[test]
    fn prompt_context_from_memory_enabled_toggles_memory_sections() {
        let enabled = PromptContext::from_memory_enabled(true);
        assert!(enabled.visible.has_provider(BuiltinProvider::Memory));
        let disabled = PromptContext::from_memory_enabled(false);
        assert!(!disabled.visible.has_provider(BuiltinProvider::Memory));
    }

    fn memory_registry() -> ToolRegistry {
        ToolRegistry::new(vec![
            ToolDefinition::new(
                "builtin-memory",
                "search_memory",
                "检索",
                serde_json::json!({"type": "object"}),
                ToolOrigin::Builtin(BuiltinProvider::Memory),
            ),
            ToolDefinition::new(
                "builtin-memory",
                "add_memory",
                "新增",
                serde_json::json!({"type": "object"}),
                ToolOrigin::Builtin(BuiltinProvider::Memory),
            ),
        ])
    }

    fn render_with(registry: &ToolRegistry) -> String {
        let visible = registry.visible_tools();
        render_system_prompt(&PromptInputs {
            visible: &visible,
            date: "2026-12-23",
            weekday: "周三",
            mcp_instructions: &[],
        })
    }

    #[test]
    fn identity_and_date_always_present() {
        let empty = ToolRegistry::new(Vec::new());
        let text = render_with(&empty);
        assert!(text.starts_with(persona::DEFAULT_SYSTEM_PROMPT));
        assert!(text.contains("当前本地日期：2026-12-23 周三。"));
    }

    #[test]
    fn memory_disabled_section_appears_without_memory_tools() {
        let empty = ToolRegistry::new(Vec::new());
        let text = render_with(&empty);
        assert!(text.contains(persona::MEMORY_DISABLED_PROMPT));
        assert!(!text.contains("长期记忆使用规则"));
    }

    #[test]
    fn memory_rules_appear_and_disabled_notice_disappears() {
        let text = render_with(&memory_registry());
        assert!(text.contains("长期记忆使用规则"));
        assert!(!text.contains(persona::MEMORY_DISABLED_PROMPT));
    }

    /// 改造前 `TOOL_USAGE_PROMPT` 是无条件拼接的；提示词只拆不改，因此这里恒在。
    #[test]
    fn tool_conventions_are_unconditional() {
        let empty = render_with(&ToolRegistry::new(Vec::new()));
        assert!(empty.contains("工具使用约定"));

        let with_tools = render_with(&memory_registry());
        assert!(with_tools.contains("工具使用约定"));
    }

    #[test]
    fn memory_sections_render_in_declared_order() {
        let text = render_with(&memory_registry());
        let extraction = text.find("【一、该记什么】").expect("该记什么应在文本里");
        let writing = text
            .find("【三、一条记忆要写成什么样】")
            .expect("写法规则应在文本里");
        assert!(extraction < writing);
    }

    #[test]
    fn mcp_instructions_are_appended_after_tools() {
        let registry = memory_registry();
        let visible = registry.visible_tools();
        let instructions = vec![McpInstructions {
            server_name: "remote".into(),
            text: "服务器自述说明".into(),
        }];
        let text = render_system_prompt(&PromptInputs {
            visible: &visible,
            date: "2026-12-23",
            weekday: "周三",
            mcp_instructions: &instructions,
        });
        let memory_pos = text.find("长期记忆使用规则").expect("记忆规则");
        let mcp_pos = text.find("服务器自述说明").expect("MCP 说明");
        assert!(memory_pos < mcp_pos);
    }
}
