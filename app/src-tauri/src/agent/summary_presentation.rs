//! 过程摘要的呈现映射：行为分类、图标与兜底文案。
//!
//! 这些是从 `agent/ui_tools.rs` 拆出来的**纯展示逻辑**：只决定一行摘要怎么显示，
//! 不参与工具注册与执行。放在 `agent` 而不是 `tools`，是因为它消费 `store::models`
//! 的 `BehaviorType`，属于会话呈现而非工具能力。
//!
//! 分类依据从 `server_id` 前缀改为 `ToolOrigin`：工具模块是来源的权威，
//! 这里只做「来源 + 工具名」到展示词的映射。

use crate::store::models::BehaviorType;
use crate::tools::definition::{BuiltinProvider, ToolDefinition, ToolOrigin};

/// 按工具定义映射行为类型与自定义图标。
pub fn classify_tool_behavior(definition: &ToolDefinition) -> (BehaviorType, Option<String>) {
    let server_id = definition.server_id.as_str();
    let is_ui = server_id == BuiltinProvider::Ui.server_id();
    if is_ui {
        return if definition.tool_name == crate::tools::builtin::ui::TOOL_SEND_MESSAGE_TO_USER {
            (BehaviorType::OutputText, Some("message-circle".to_string()))
        } else {
            (BehaviorType::OtherTool, Some("layout-grid".to_string()))
        };
    }
    match definition.origin {
        ToolOrigin::Builtin if server_id == BuiltinProvider::Memory.server_id() => {
            let icon = match definition.tool_name.as_str() {
                "search_memory" | "search_evidence" => "search",
                "list_memories" => "database",
                _ => "file-edit",
            };
            (BehaviorType::ReadWrite, Some(icon.to_string()))
        }
        ToolOrigin::Builtin if server_id == BuiltinProvider::Schedule.server_id() => {
            (BehaviorType::ReadWrite, Some("calendar".to_string()))
        }
        ToolOrigin::Builtin if server_id == BuiltinProvider::Time.server_id() => {
            (BehaviorType::OtherTool, Some("clock".to_string()))
        }
        ToolOrigin::Builtin if server_id == BuiltinProvider::ToolSearch.server_id() => {
            (BehaviorType::Connector, Some("search".to_string()))
        }
        ToolOrigin::Builtin => (BehaviorType::OtherTool, Some("wrench".to_string())),
        ToolOrigin::Mcp => (BehaviorType::Connector, Some("plug".to_string())),
        ToolOrigin::Script => (BehaviorType::OtherTool, Some("code".to_string())),
    }
}

/// AI 未填写 `intent` 时的兜底中文摘要，避免摘要行出现空文本。
pub fn fallback_tool_intent(definition: Option<&ToolDefinition>, tool_name: &str) -> String {
    let name = definition
        .map(|definition| definition.tool_name.as_str())
        .unwrap_or(tool_name);
    if let Some(definition) = definition
        && definition.server_id == crate::tools::BuiltinProvider::Ui.server_id()
    {
        return match name {
            crate::tools::builtin::ui::TOOL_SEND_MESSAGE_TO_USER => {
                "正在向你写入发送消息".to_string()
            }
            crate::tools::builtin::ui::TOOL_SHOW_CARDS => "正在为你整理展示卡片".to_string(),
            _ => "正在准备界面内容".to_string(),
        };
    }
    match name {
        "search_memory" => "正在查找相关长期记忆".to_string(),
        "list_memories" => "正在浏览长期记忆列表".to_string(),
        "search_evidence" => "正在查找记忆原始依据".to_string(),
        "add_memory" => "正在记录新的长期记忆".to_string(),
        "update_memory" => "正在更新长期记忆".to_string(),
        "delete_memory" => "正在准备删除一条记忆".to_string(),
        "search_schedules" => "正在检索日程安排".to_string(),
        "list_schedule_occurrences" => "正在查看日程与待办事项".to_string(),
        "add_schedule" => "正在创建新的日程".to_string(),
        "update_schedule" => "正在更新日程安排".to_string(),
        "set_schedule_status" => "正在更新待办完成状态".to_string(),
        "delete_schedule" => "正在准备删除日程".to_string(),
        "echo" => "正在执行回显测试工具".to_string(),
        "get_current_time" => "正在查询当前时间".to_string(),
        "tool_search" => "正在检索可用的工具".to_string(),
        other if !other.trim().is_empty() => format!("正在使用工具 {}", other.replace('_', " ")),
        _ => "正在调用工具".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::builtin;
    use crate::tools::ToolRegistry;

    #[test]
    fn builtin_ui_tools_map_to_presentation_kinds() {
        let registry = ToolRegistry::new(builtin::ui::tool_definitions());
        let bubble = registry.resolve("builtin-ui__send_message_to_user").expect("应存在");
        let (behavior, icon) = classify_tool_behavior(bubble);
        assert_eq!(behavior, BehaviorType::OutputText);
        assert_eq!(icon.as_deref(), Some("message-circle"));

        let cards = registry.resolve("builtin-ui__show_cards").expect("应存在");
        let (behavior, icon) = classify_tool_behavior(cards);
        assert_eq!(behavior, BehaviorType::OtherTool);
        assert_eq!(icon.as_deref(), Some("layout-grid"));
    }

    #[test]
    fn memory_and_schedule_tools_are_read_write() {
        let registry = ToolRegistry::new(builtin::memory::tool_definitions());
        let search = registry
            .resolve("builtin-memory__search_memory")
            .expect("应存在");
        assert_eq!(classify_tool_behavior(search).0, BehaviorType::ReadWrite);
        assert_eq!(classify_tool_behavior(search).1.as_deref(), Some("search"));

        let registry = ToolRegistry::new(builtin::schedule::tool_definitions());
        let schedule = registry
            .resolve("builtin-schedule__add_schedule")
            .expect("应存在");
        assert_eq!(classify_tool_behavior(schedule).0, BehaviorType::ReadWrite);
        assert_eq!(classify_tool_behavior(schedule).1.as_deref(), Some("calendar"));
    }

    #[test]
    fn time_tool_maps_to_clock_icon() {
        let registry = ToolRegistry::new(builtin::time::tool_definitions());
        let time = registry
            .resolve("builtin-time__get_current_time")
            .expect("应存在");
        let (behavior, icon) = classify_tool_behavior(time);
        assert_eq!(behavior, BehaviorType::OtherTool);
        assert_eq!(icon.as_deref(), Some("clock"));
        assert_eq!(
            fallback_tool_intent(Some(time), "get_current_time"),
            "正在查询当前时间"
        );
    }

    #[test]
    fn external_tools_are_connectors() {
        let registry = ToolRegistry::new(vec![crate::tools::ToolDefinition::new(
            "github",
            "create_issue",
            "说明",
            serde_json::json!({"type": "object"}),
            ToolOrigin::Mcp,
        )]);
        let definition = registry.resolve("github__create_issue").expect("应存在");
        let (behavior, icon) = classify_tool_behavior(definition);
        assert_eq!(behavior, BehaviorType::Connector);
        assert_eq!(icon.as_deref(), Some("plug"));
    }

    #[test]
    fn fallback_intent_never_empty() {
        let registry = ToolRegistry::new(builtin::schedule::tool_definitions());
        let list = registry
            .resolve("builtin-schedule__list_schedule_occurrences")
            .expect("应存在");
        assert!(!fallback_tool_intent(Some(list), "list_schedule_occurrences").is_empty());
        assert!(!fallback_tool_intent(None, "srv-weather__get_weather").is_empty());
        assert!(!fallback_tool_intent(None, "").is_empty());
    }
}
