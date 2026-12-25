//! 内置 UI provider：`show_cards` / `send_message_to_user` 两个交互工具。
//!
//! 这两个工具不读写业务数据，只驱动界面：插入功能卡片、发送独立正文气泡。
//! 它们是产品形态本身，因此**不进 `mcp_servers` 表、不可关闭**，恒 `Direct`、
//! 恒 `Skip` 审批（抄 ZCode 的 `needsApproval: false` 语义：进程内、无外部副作用）。

use serde_json::{Value, json};

use crate::prompt::section::PromptSection;
use crate::store::models::MessageBlock;
use crate::tools::builtin::{BuiltinExecuteContext, BuiltinExecuteFuture};
use crate::tools::definition::{
    BuiltinProvider, ToolApprovalSpec, ToolCallResult, ToolDefinition, ToolOrigin,
};

pub const TOOL_SHOW_CARDS: &str = "show_cards";
/// 向用户发送正文消息气泡；`intent` 为本轮聊天的整体行动意图。
pub const TOOL_SEND_MESSAGE_TO_USER: &str = "send_message_to_user";

/// 两个工具的定义。始终自动放行，不触发审批弹窗。
pub fn tool_definitions() -> Vec<ToolDefinition> {
    vec![
        ToolDefinition::new(
            crate::tools::definition::BuiltinProvider::Ui.server_id(),
            TOOL_SHOW_CARDS,
            "在主对话流中插入一张功能卡片（待办/日程卡片或记忆卡片），供用户直接查看与勾选。\
由你先调用查询工具拿到真实 id，再把需要展示给用户的 id 列表传入 itemIds。",
            json!({
                "type": "object",
                "properties": {
                    "cardType": {
                        "type": "string",
                        "enum": ["schedule", "todo", "memory"],
                        "description": "卡片类型：schedule/todo=日程与待办卡片，memory=记忆卡片"
                    },
                    "itemIds": {
                        "type": "array",
                        "items": { "type": "string" },
                        "minItems": 1,
                        "maxItems": 20,
                        "description": "要渲染的条目 id 列表（来自日程或记忆工具返回的 id / scheduleId）"
                    },
                    "title": {
                        "type": "string",
                        "description": "可选卡片标题，例如「今天的待办」「本周安排」"
                    },
                    "intent": {
                        "type": "string",
                        "description": "用简短自然的中文一句话说明当前操作，如「正在为你整理今天的待办卡片」"
                    }
                },
                "required": ["cardType", "itemIds"],
                "additionalProperties": false
            }),
            ToolOrigin::Builtin(BuiltinProvider::Ui),
        )
        .with_approval(ToolApprovalSpec::SKIP)
        .with_search_hint("在对话流里插入待办、日程或记忆卡片"),
        ToolDefinition::new(
            crate::tools::definition::BuiltinProvider::Ui.server_id(),
            TOOL_SEND_MESSAGE_TO_USER,
            "发送消息给用户（向对话流发送一条正文气泡）。每次回复用户时请调用本工具发送正文；若需拆成多条气泡，可多次调用。intent 必须填写本轮聊天的整体行动意图。",
            json!({
                "type": "object",
                "properties": {
                    "content": {
                        "type": "string",
                        "description": "正文内容（支持 Markdown）"
                    },
                    "intent": {
                        "type": "string",
                        "description": "意图文本：本轮聊天的整体行动意图，用简短自然的中文动宾短语概括，不要加「正在」等进行时前缀，如「回复用户的测试消息」「整理今天的待办并给出建议」「回答问题并询问后续需求」"
                    }
                },
                "required": ["content", "intent"],
                "additionalProperties": false
            }),
            ToolOrigin::Builtin(BuiltinProvider::Ui),
        )
        .with_approval(ToolApprovalSpec::SKIP)
        // 消息即最终答复：本轮只调用了它且成功送达时直接收尾，
        // 不再请求模型追加「已回复」之类的确认文本。
        .with_stop_turn_on_success(true)
        .with_search_hint("向用户发送正文消息气泡"),
    ]
}

/// UI 工具不贡献独立提示词段落：它们的用法已经写在 `TOOL_USAGE_PROMPT` 里，
/// 且属于「跨工具行为约定」而非某个工具专属规则。本次重构不拆分那段文本。
pub fn prompt_sections() -> Vec<PromptSection> {
    Vec::new()
}

/// 统一执行入口：用上下文的当前时间，返回回执与待追加的消息块。
pub fn execute_tool<'a>(
    context: &'a mut BuiltinExecuteContext<'_>,
    tool_name: &str,
    arguments: Value,
) -> BuiltinExecuteFuture<'a> {
    let now_ms = context.now_ms;
    let result = execute(tool_name, &arguments, now_ms);
    Box::pin(async move {
        let (reply, block) = result?;
        Ok(ToolCallResult::success_with_block(reply, block))
    })
}

/// 执行 UI 工具，返回「回填给模型的文本」与「要追加到助手消息里的块」。
pub fn execute(
    tool_name: &str,
    arguments: &Value,
    now_ms: i64,
) -> Result<(String, MessageBlock), String> {
    let object = arguments
        .as_object()
        .ok_or_else(|| "参数必须是 JSON 对象".to_string())?;

    match tool_name {
        TOOL_SHOW_CARDS => {
            let raw_type = object
                .get("cardType")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "缺少必需参数 cardType".to_string())?;
            let card_type = match raw_type {
                "schedule" | "todo" => "schedule".to_string(),
                "memory" => "memory".to_string(),
                other => return Err(format!("不支持的卡片类型: {other}")),
            };
            let raw_ids = object
                .get("itemIds")
                .and_then(Value::as_array)
                .ok_or_else(|| "缺少必需参数 itemIds（必须为字符串数组）".to_string())?;
            let mut item_ids: Vec<String> = Vec::new();
            for value in raw_ids {
                if let Some(id) = value.as_str().map(str::trim).filter(|text| !text.is_empty())
                    && !item_ids.iter().any(|existing| existing == id)
                {
                    item_ids.push(id.to_string());
                }
            }
            if item_ids.is_empty() {
                return Err("itemIds 不能为空".to_string());
            }
            let title = object
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string);
            let block = MessageBlock::FeatureCard {
                id: format!("blk_{}", uuid::Uuid::new_v4()),
                card_type: card_type.clone(),
                title,
                item_ids: item_ids.clone(),
                created_at: now_ms,
            };
            let reply = json!({
                "ok": true,
                "cardType": card_type,
                "renderedCount": item_ids.len(),
                "itemIds": item_ids,
            })
            .to_string();
            Ok((reply, block))
        }
        TOOL_SEND_MESSAGE_TO_USER => {
            // `intent` 已由 `run_tool_stage` 通过 `extract_and_strip_intent` 提前提取并剥离。
            let content = object
                .get("content")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "缺少必需参数 content".to_string())?
                .to_string();
            let block = MessageBlock::Text {
                id: format!("blk_{}", uuid::Uuid::new_v4()),
                content,
                created_at: now_ms,
            };
            let reply = json!({
                "ok": true,
                "note": "消息已展示给用户，无需确认或重复。"
            })
            .to_string();
            Ok((reply, block))
        }
        other => Err(format!("未知的交互工具: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn definitions_are_always_allowed_and_direct() {
        let definitions = tool_definitions();
        assert_eq!(definitions.len(), 2);
        for definition in &definitions {
            assert_eq!(definition.server_id, "builtin-ui");
            assert_eq!(definition.approval, ToolApprovalSpec::SKIP);
            assert!(!definition.approval.needs_approval);
            assert_eq!(
                definition.exposure,
                crate::tools::ToolExposure::Direct
            );
        }
        let cards = definitions
            .iter()
            .find(|definition| definition.tool_name == TOOL_SHOW_CARDS)
            .expect("应包含 show_cards");
        assert!(!cards.stop_turn_on_success);
        let message = definitions
            .iter()
            .find(|definition| definition.tool_name == TOOL_SEND_MESSAGE_TO_USER)
            .expect("应包含 send_message_to_user");
        assert!(message.stop_turn_on_success, "消息工具成功即收尾本轮");
    }

    #[test]
    fn send_message_to_user_requires_content_and_intent_in_schema() {
        let definitions = tool_definitions();
        let send_message = definitions
            .iter()
            .find(|definition| definition.tool_name == TOOL_SEND_MESSAGE_TO_USER)
            .expect("应包含 send_message_to_user 工具");
        let required = send_message.parameters["required"]
            .as_array()
            .expect("schema 应含 required");
        assert!(required.iter().any(|value| value == "content"));
        assert!(required.iter().any(|value| value == "intent"));
    }

    #[test]
    fn show_cards_builds_card_block_and_dedups_ids() {
        let arguments = json!({
            "cardType": "todo",
            "itemIds": ["a", "a", "b"],
            "title": "今天的待办"
        });
        let (reply, block) = execute(TOOL_SHOW_CARDS, &arguments, 1000).expect("应成功");
        match block {
            MessageBlock::FeatureCard {
                card_type,
                item_ids,
                title,
                ..
            } => {
                assert_eq!(card_type, "schedule", "todo 应归一为 schedule");
                assert_eq!(item_ids, vec!["a".to_string(), "b".to_string()]);
                assert_eq!(title.as_deref(), Some("今天的待办"));
            }
            other => panic!("应为 FeatureCard，实际 {other:?}"),
        }
        let parsed: Value = serde_json::from_str(&reply).expect("回执应为 JSON");
        assert_eq!(parsed["renderedCount"], 2);
    }

    #[test]
    fn send_message_requires_content() {
        assert!(execute(TOOL_SEND_MESSAGE_TO_USER, &json!({}), 0).is_err());
        let (_, block) =
            execute(TOOL_SEND_MESSAGE_TO_USER, &json!({"content": "在的"}), 5).expect("应成功");
        match block {
            MessageBlock::Text { content, .. } => assert_eq!(content, "在的"),
            other => panic!("应为 Text，实际 {other:?}"),
        }
    }

    #[test]
    fn unknown_tool_and_bad_arguments_are_reported() {
        assert!(execute("other", &json!({}), 0).is_err());
        assert!(execute(TOOL_SHOW_CARDS, &json!({"cardType": "nope", "itemIds": ["a"]}), 0).is_err());
        assert!(execute(TOOL_SHOW_CARDS, &json!({"cardType": "memory", "itemIds": []}), 0).is_err());
        assert!(execute(TOOL_SHOW_CARDS, &json!("text"), 0).is_err());
    }

    #[test]
    fn no_prompt_sections() {
        assert!(prompt_sections().is_empty());
    }
}
