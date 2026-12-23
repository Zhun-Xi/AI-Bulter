//! 内置记忆 provider：工具定义、审批策略、提示词段落与进程内执行。
//!
//! 工具名与改造前完全一致（`builtin-memory__<tool>`），因此 `tool_approval_rules`
//! 的既有键与历史 `protocol_messages` 都无需迁移。

use crate::memory::prompt::{
    MEMORY_SECTION_DEDUP, MEMORY_SECTION_DELETE, MEMORY_SECTION_EVIDENCE,
    MEMORY_SECTION_EXTRACTION, MEMORY_SECTION_RECALL, MEMORY_SECTION_SCHEDULE_LINK,
    MEMORY_SECTION_USAGE, MEMORY_SECTION_WRITING,
};
use crate::memory::builtin_mcp;
use crate::prompt::persona;
use crate::prompt::section::{
    ORDER_TOOL_MEMORY_DEDUP, ORDER_TOOL_MEMORY_DELETE, ORDER_TOOL_MEMORY_EVIDENCE,
    ORDER_TOOL_MEMORY_EXTRACTION, ORDER_TOOL_MEMORY_RECALL, ORDER_TOOL_MEMORY_SCHEDULE_LINK,
    ORDER_TOOL_MEMORY_USAGE, ORDER_TOOL_MEMORY_WRITING, PromptSection,
};
use crate::tools::builtin::{BuiltinExecuteContext, BuiltinExecuteFuture};
use crate::tools::definition::{
    BuiltinProvider, ToolApprovalSpec, ToolCallResult, ToolDefinition, ToolOrigin,
};
use crate::tools::VisibleTools;

/// 六个工具的定义。审批与收尾策略来自改造前散落在 `memory/mod.rs` 的分类函数：
/// - 写类（add/update/delete）→ `stop_turn_on_success`
/// - delete → 强制逐次审批
pub fn tool_definitions() -> Vec<ToolDefinition> {
    builtin_mcp::tool_infos()
        .into_iter()
        .map(|info| {
            let tool_name = info.name.clone();
            let definition = ToolDefinition::new(
                crate::tools::definition::BuiltinProvider::Memory.server_id(),
                &info.name,
                &info.description,
                info.parameters,
                ToolOrigin::Builtin(BuiltinProvider::Memory),
            );
            let definition = match tool_name.as_str() {
                "delete_memory" => definition
                    .with_approval(ToolApprovalSpec::ALWAYS_ASK)
                    .with_stop_turn_on_success(true),
                "add_memory" | "update_memory" => {
                    definition.with_stop_turn_on_success(true)
                }
                _ => definition,
            };
            definition.with_search_hint(&info.description)
        })
        .collect()
}

/// 记忆规则段落：按原文章节切分，逐段按可见工具集门控。
///
/// 门控依据是「相关的工具此刻是否可见」：写工具不在时，讲怎么写的规则没有意义；
/// 但【六】里含「未来计划必须同时建日程」，它属于写工具在场时才成立的规则，
/// 因此同样挂在写工具上——与改造前「记忆整体启用/停用」的粒度一致。
pub fn prompt_sections() -> Vec<PromptSection> {
    vec![
        PromptSection::when(
            "tool:memory:extraction",
            ORDER_TOOL_MEMORY_EXTRACTION,
            MEMORY_SECTION_EXTRACTION,
            |visible| visible.has_memory_writes(),
        ),
        PromptSection::when(
            "tool:memory:writing",
            ORDER_TOOL_MEMORY_WRITING,
            MEMORY_SECTION_WRITING,
            |visible| visible.has_memory_writes(),
        ),
        PromptSection::when(
            "tool:memory:dedup",
            ORDER_TOOL_MEMORY_DEDUP,
            MEMORY_SECTION_DEDUP,
            |visible| visible.has_memory_writes(),
        ),
        PromptSection::when(
            "tool:memory:schedule-link",
            ORDER_TOOL_MEMORY_SCHEDULE_LINK,
            MEMORY_SECTION_SCHEDULE_LINK,
            |visible| visible.has_memory_writes(),
        ),
        PromptSection::when(
            "tool:memory:recall",
            ORDER_TOOL_MEMORY_RECALL,
            MEMORY_SECTION_RECALL,
            |visible| visible.has_recall_tools(),
        ),
        PromptSection::when(
            "tool:memory:delete",
            ORDER_TOOL_MEMORY_DELETE,
            MEMORY_SECTION_DELETE,
            |visible| visible.has("builtin-memory__delete_memory"),
        ),
        PromptSection::when(
            "tool:memory:evidence",
            ORDER_TOOL_MEMORY_EVIDENCE,
            MEMORY_SECTION_EVIDENCE,
            |visible| visible.has_memory_writes(),
        ),
        PromptSection::when(
            "tool:memory:usage",
            ORDER_TOOL_MEMORY_USAGE,
            MEMORY_SECTION_USAGE,
            |visible| visible.has_recall_tools(),
        ),
    ]
}

/// 记忆库停用说明：无任何记忆工具时输出。
///
/// 单独暴露出来是因为它和上面 8 段互斥：有工具时不说「已停用」，没工具时不说用法。
pub fn disabled_prompt() -> &'static str {
    persona::MEMORY_DISABLED_PROMPT
}

/// 统一执行入口：转交 `memory::builtin_mcp::execute`。
pub fn execute_tool<'a>(
    context: &'a mut BuiltinExecuteContext<'_>,
    tool_name: &str,
    arguments: serde_json::Value,
) -> BuiltinExecuteFuture<'a> {
    let memory = &context.state.memory;
    let db = &context.state.db;
    let memory_context = context.memory_context;
    let tool_name = tool_name.to_string();
    Box::pin(async move {
        let text = builtin_mcp::execute(memory, db, memory_context, &tool_name, &arguments).await?;
        Ok(ToolCallResult::success(text))
    })
}

/// 该 provider 是否在给定可见工具集里出现。
pub fn is_visible(visible: &VisibleTools) -> bool {
    visible.has_provider(BuiltinProvider::Memory)
}

/// 工具参数里的 `search_memory` 等名字常量，供门控使用。
pub mod tools {
    pub const SEARCH_MEMORY: &str = "builtin-memory__search_memory";
    pub const LIST_MEMORIES: &str = "builtin-memory__list_memories";
    pub const SEARCH_EVIDENCE: &str = "builtin-memory__search_evidence";
    pub const ADD_MEMORY: &str = "builtin-memory__add_memory";
    pub const UPDATE_MEMORY: &str = "builtin-memory__update_memory";
    pub const DELETE_MEMORY: &str = "builtin-memory__delete_memory";
}

/// 示例：`show_cards` 的 cardType 取值之一。
pub const CARD_TYPE_MEMORY: &str = "memory";

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::registry::ToolRegistry;

    #[test]
    fn definitions_match_legacy_names_and_policies() {
        let definitions = tool_definitions();
        assert_eq!(definitions.len(), 6);

        let by_name = |name: &str| {
            definitions
                .iter()
                .find(|definition| definition.tool_name == name)
                .unwrap_or_else(|| panic!("缺少工具 {name}"))
        };

        for name in [
            "search_memory",
            "list_memories",
            "search_evidence",
            "add_memory",
            "update_memory",
            "delete_memory",
        ] {
            assert_eq!(
                by_name(name).model_name,
                format!("builtin-memory__{name}"),
                "工具名必须与既有审批规则键一致"
            );
        }

        // 写类工具收尾本轮；读类不收尾。
        for name in ["add_memory", "update_memory", "delete_memory"] {
            assert!(by_name(name).stop_turn_on_success, "{name} 应结束本轮");
        }
        for name in ["search_memory", "list_memories", "search_evidence"] {
            assert!(!by_name(name).stop_turn_on_success, "{name} 不应结束本轮");
        }

        // 只有 delete 强制逐次审批。
        assert!(by_name("delete_memory").approval.always_ask);
        for name in [
            "search_memory",
            "list_memories",
            "search_evidence",
            "add_memory",
            "update_memory",
        ] {
            assert!(!by_name(name).approval.always_ask, "{name} 不应强制逐次审批");
            assert!(by_name(name).approval.needs_approval);
        }
        assert_eq!(
            by_name("delete_memory").approval.allow_always,
            crate::tools::AllowAlways::Never
        );
    }

    #[test]
    fn sections_appear_only_when_relevant_tools_are_visible() {
        let read_only = ToolRegistry::new(
            tool_definitions()
                .into_iter()
                .filter(|definition| definition.tool_name == "search_memory")
                .collect(),
        );
        let visible = read_only.visible_tools();
        let sections = prompt_sections();
        let rendered: Vec<&str> = sections
            .iter()
            .filter(|section| section.render(&visible).is_some())
            .map(|section| section.name.as_str())
            .collect();
        assert_eq!(
            rendered,
            vec!["tool:memory:recall", "tool:memory:usage"]
        );
    }

    #[test]
    fn all_sections_render_with_full_toolset() {
        let registry = ToolRegistry::new(tool_definitions());
        let visible = registry.visible_tools();
        let sections = prompt_sections();
        let rendered = sections
            .iter()
            .filter(|section| section.render(&visible).is_some())
            .count();
        assert_eq!(rendered, sections.len());
    }

    #[test]
    fn no_section_renders_without_memory_tools() {
        let registry = ToolRegistry::new(Vec::new());
        let visible = registry.visible_tools();
        for section in prompt_sections() {
            assert!(section.render(&visible).is_none(), "{} 不应渲染", section.name);
        }
    }
}
