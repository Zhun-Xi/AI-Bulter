//! 内置日程 provider：工具定义、审批策略与进程内执行。
//!
//! 工具名与改造前完全一致（`builtin-schedule__<tool>`），审批规则键不变。
//!
//! 日程目前**没有**系统提示词段落——改造前也没有，本次重构不新增（提示词只拆不改）。
//! 用法说明全部在工具自身的 `description` 里，跟着 `tools` 段下发。

use crate::prompt::section::PromptSection;
use crate::schedule::builtin_mcp;
use crate::tools::builtin::{BuiltinExecuteContext, BuiltinExecuteFuture};
use crate::tools::definition::{
    BuiltinProvider, ToolApprovalSpec, ToolCallResult, ToolDefinition, ToolOrigin,
};

/// 六个工具的定义。审批与收尾策略来自改造前 `schedule/mod.rs` 的分类函数：
/// - 写类（add/update/set_status/delete）→ `stop_turn_on_success`
/// - delete → 强制逐次审批
pub fn tool_definitions() -> Vec<ToolDefinition> {
    builtin_mcp::tool_infos()
        .into_iter()
        .map(|info| {
            let tool_name = info.name.clone();
            let definition = ToolDefinition::new(
                crate::tools::definition::BuiltinProvider::Schedule.server_id(),
                &info.name,
                &info.description,
                info.parameters,
                ToolOrigin::Builtin(BuiltinProvider::Schedule),
            );
            let definition = match tool_name.as_str() {
                "delete_schedule" => definition
                    .with_approval(ToolApprovalSpec::ALWAYS_ASK)
                    .with_stop_turn_on_success(true),
                "add_schedule" | "update_schedule" | "set_schedule_status" => {
                    definition.with_stop_turn_on_success(true)
                }
                _ => definition,
            };
            definition.with_search_hint(&info.description)
        })
        .collect()
}

/// 日程不贡献系统提示词段落。
///
/// 返回空切片而不是省略函数：`builtin::prompt_sections()` 统一遍历所有 provider，
/// 每个 provider 都必须回答「你有几段」，空答案也显式写出。
pub fn prompt_sections() -> Vec<PromptSection> {
    Vec::new()
}

/// 统一执行入口：转交 `schedule::builtin_mcp::execute`。
pub fn execute_tool<'a>(
    context: &'a mut BuiltinExecuteContext<'_>,
    tool_name: &str,
    arguments: serde_json::Value,
) -> BuiltinExecuteFuture<'a> {
    let db = &context.state.db;
    let data_dir = &context.state.data_dir;
    let result = builtin_mcp::execute(db, data_dir, tool_name, &arguments);
    Box::pin(async move {
        let text = result?;
        Ok(ToolCallResult::success(text))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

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
            "search_schedules",
            "list_schedule_occurrences",
            "add_schedule",
            "update_schedule",
            "set_schedule_status",
            "delete_schedule",
        ] {
            assert_eq!(
                by_name(name).model_name,
                format!("builtin-schedule__{name}"),
                "工具名必须与既有审批规则键一致"
            );
        }

        for name in [
            "add_schedule",
            "update_schedule",
            "set_schedule_status",
            "delete_schedule",
        ] {
            assert!(by_name(name).stop_turn_on_success, "{name} 应结束本轮");
        }
        for name in ["search_schedules", "list_schedule_occurrences"] {
            assert!(!by_name(name).stop_turn_on_success, "{name} 不应结束本轮");
        }

        assert!(by_name("delete_schedule").approval.always_ask);
        for name in [
            "search_schedules",
            "list_schedule_occurrences",
            "add_schedule",
            "update_schedule",
            "set_schedule_status",
        ] {
            assert!(!by_name(name).approval.always_ask);
            assert!(by_name(name).approval.needs_approval);
        }
    }

    #[test]
    fn no_prompt_sections() {
        assert!(prompt_sections().is_empty());
    }
}
