//! 聊天交互内置工具与工具意图（intent）/行为分类辅助。
//!
//! - `builtin-ui__show_cards`：由 AI 指定要展示的待办/日程或记忆 `itemIds`，前端渲染为功能卡片块；
//! - `builtin-ui__send_message_to_user`：由 AI 向用户发送正文消息气泡，并附带本轮整体行动意图 `intent`；
//! - 通用工具 `intent` 注入与剥离：向模型暴露可选 `intent` 字段，执行前剥离，避免影响外部 MCP 或严格 Schema 校验。

use serde_json::{Value, json};

use crate::store::models::{BehaviorType, MessageBlock};
use crate::tools::definitions::{ToolDefinition, ToolSource};
use crate::tools::naming;

pub const BUILTIN_UI_SERVER_ID: &str = "builtin-ui";
pub const TOOL_SHOW_CARDS: &str = "show_cards";
pub const TOOL_SEND_MESSAGE_TO_USER: &str = "send_message_to_user";
/// 历史工具名兼容常量；新请求仅暴露 [`TOOL_SEND_MESSAGE_TO_USER`]。
pub const TOOL_SEND_BUBBLE: &str = "send_bubble";

pub fn is_send_message_tool(tool_name: &str) -> bool {
    tool_name == TOOL_SEND_MESSAGE_TO_USER || tool_name == TOOL_SEND_BUBBLE
}

/// 内置交互工具定义：始终自动放行，不触发审批弹窗。
pub fn tool_definitions() -> Vec<ToolDefinition> {
    vec![
        ToolDefinition {
            server_id: BUILTIN_UI_SERVER_ID.to_string(),
            tool_name: TOOL_SHOW_CARDS.to_string(),
            model_name: naming::build_model_name(BUILTIN_UI_SERVER_ID, TOOL_SHOW_CARDS),
            description: "在主对话流中插入一张功能卡片（待办/日程卡片或记忆卡片），供用户直接查看与勾选。\
由你先调用查询工具拿到真实 id，再把需要展示给用户的 id 列表传入 itemIds。"
                .to_string(),
            parameters: json!({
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
            source: ToolSource::Builtin,
        },
        ToolDefinition {
            server_id: BUILTIN_UI_SERVER_ID.to_string(),
            tool_name: TOOL_SEND_MESSAGE_TO_USER.to_string(),
            model_name: naming::build_model_name(BUILTIN_UI_SERVER_ID, TOOL_SEND_MESSAGE_TO_USER),
            description: "发送消息给用户（向对话流发送一条正文气泡）。每次回复用户时请调用本工具发送正文；若需拆成多条气泡，可多次调用。intent 必须填写本轮聊天的整体行动意图。"
                .to_string(),
            parameters: json!({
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
            source: ToolSource::Builtin,
        },
    ]
}

pub fn is_ui_tool(server_id: &str) -> bool {
    server_id == BUILTIN_UI_SERVER_ID
}

/// 执行 `builtin-ui` 工具，返回 `(工具回填给模型的文本, 产生的消息块)`。
pub fn execute_ui_tool(
    tool_name: &str,
    arguments_json: &str,
    now_ms: i64,
) -> Result<(String, MessageBlock), String> {
    let parsed: Value =
        serde_json::from_str(arguments_json).map_err(|err| format!("工具参数不是合法 JSON: {err}"))?;
    let object = parsed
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
            let mut item_ids = Vec::new();
            for value in raw_ids {
                if let Some(id) = value.as_str().map(str::trim).filter(|s| !s.is_empty())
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
        name if is_send_message_tool(name) => {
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

/// 为任意工具参数 Schema 注入可选 `intent` 字段，便于模型填写人类可读的当前意图。
pub fn inject_intent_property(parameters: &Value) -> Value {
    let mut cloned = parameters.clone();
    let Some(root) = cloned.as_object_mut() else {
        return cloned;
    };
    if root.get("type").and_then(Value::as_str) != Some("object") {
        return cloned;
    }
    let properties = root
        .entry("properties".to_string())
        .or_insert_with(|| json!({}));
    if let Some(props_map) = properties.as_object_mut()
        && !props_map.contains_key("intent")
    {
        props_map.insert(
            "intent".to_string(),
            json!({
                "type": "string",
                "description": "用简短自然的中文一句话说明本次调用正在做什么（用于界面进度摘要），例如「正在查看今天的待办事项」"
            }),
        );
    }
    cloned
}

/// 从工具调用参数 JSON 中提取 `intent`，并返回剥离了 `intent` 后的参数 JSON（供底层工具/外部 MCP 执行）。
pub fn extract_and_strip_intent(arguments_json: &str) -> (Option<String>, String) {
    let Ok(mut value) = serde_json::from_str::<Value>(arguments_json) else {
        return (None, arguments_json.to_string());
    };
    let Some(map) = value.as_object_mut() else {
        return (None, arguments_json.to_string());
    };
    let intent = map
        .remove("intent")
        .and_then(|v| v.as_str().map(str::trim).map(str::to_string))
        .filter(|s| !s.is_empty());
    let cleaned = serde_json::to_string(&value).unwrap_or_else(|_| arguments_json.to_string());
    (intent, cleaned)
}

/// 只读提取参数 JSON 中的 `intent`（不修改原字符串）。
pub fn extract_intent(arguments_json: &str) -> Option<String> {
    let value: Value = serde_json::from_str(arguments_json).ok()?;
    value
        .as_object()?
        .get("intent")?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// 按工具归属映射行为类型与自定义图标。
pub fn classify_tool_behavior(server_id: &str, tool_name: &str) -> (BehaviorType, Option<String>) {
    if server_id == BUILTIN_UI_SERVER_ID {
        if is_send_message_tool(tool_name) {
            return (BehaviorType::OutputText, Some("message-circle".to_string()));
        }
        return (BehaviorType::OtherTool, Some("layout-grid".to_string()));
    }
    if server_id == crate::memory::BUILTIN_MEMORY_SERVER_ID {
        let icon = match tool_name {
            "search_memory" | "search_evidence" => "search",
            "list_memories" => "database",
            _ => "file-edit",
        };
        return (BehaviorType::ReadWrite, Some(icon.to_string()));
    }
    if server_id == crate::schedule::BUILTIN_SCHEDULE_SERVER_ID {
        return (BehaviorType::ReadWrite, Some("calendar".to_string()));
    }
    if server_id.starts_with("builtin-") {
        return (BehaviorType::OtherTool, Some("wrench".to_string()));
    }
    (BehaviorType::Connector, Some("plug".to_string()))
}

/// AI 未填写 `intent` 时的兜底中文摘要，避免摘要行出现空文本。
pub fn fallback_tool_intent(server_id: &str, tool_name: &str) -> String {
    if server_id == BUILTIN_UI_SERVER_ID {
        return match tool_name {
            name if is_send_message_tool(name) => "正在向你写入发送消息".to_string(),
            TOOL_SHOW_CARDS => "正在为你整理展示卡片".to_string(),
            _ => "正在准备界面内容".to_string(),
        };
    }
    match tool_name {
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
        other if !other.trim().is_empty() => format!("正在使用工具 {}", other.replace('_', " ")),
        _ => "正在调用工具".to_string(),
    }
}

const INTENT_TAG_PAIRS: [(&str, &str); 2] = [("<intent>", "</intent>"), ("<意图>", "</意图>")];
const MAX_INTENT_TAG_BYTES: usize = 256;
const MAX_INTENT_CHARS: usize = 48;

#[derive(Debug, Default, PartialEq, Eq)]
pub struct IntentParseOutput {
    pub intent: Option<String>,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IntentParseState {
    Detecting,
    BufferingBody,
    TrimmingAfterClose,
    Done,
}

/// 流式防御性剥离直接回复正文开头意外出现的 `<intent>...</intent>` 或 `<意图>...</意图>` 标签。
///
/// 系统提示词已改为通过结构化工具 `send_message_to_user` 传递意图；此解析器仅作兜底清洗，
/// 防止历史上下文诱导或模型幻觉将意图标签泄漏进正文气泡。
pub struct IntentPrefixParser {
    state: IntentParseState,
    buffer: String,
    active_tags: Option<(&'static str, &'static str)>,
}

impl Default for IntentPrefixParser {
    fn default() -> Self {
        Self::new()
    }
}

impl IntentPrefixParser {
    pub fn new() -> Self {
        Self {
            state: IntentParseState::Detecting,
            buffer: String::new(),
            active_tags: None,
        }
    }

    pub fn push(&mut self, chunk: &str) -> IntentParseOutput {
        if chunk.is_empty() {
            return IntentParseOutput::default();
        }
        if self.state == IntentParseState::Done {
            return IntentParseOutput {
                intent: None,
                text: chunk.to_string(),
            };
        }
        self.buffer.push_str(chunk);
        let mut out = IntentParseOutput::default();

        loop {
            match self.state {
                IntentParseState::Detecting => {
                    let trimmed = self.buffer.trim_start();
                    if trimmed.is_empty() {
                        if self.buffer.len() > MAX_INTENT_TAG_BYTES {
                            out.text.push_str(&self.buffer);
                            self.buffer.clear();
                            self.state = IntentParseState::Done;
                        }
                        break;
                    }
                    if let Some((open_tag, close_tag)) = INTENT_TAG_PAIRS
                        .iter()
                        .copied()
                        .find(|(open, _)| trimmed.starts_with(open))
                    {
                        let rest = trimmed[open_tag.len()..].to_string();
                        self.buffer = rest;
                        self.active_tags = Some((open_tag, close_tag));
                        self.state = IntentParseState::BufferingBody;
                        continue;
                    }
                    if INTENT_TAG_PAIRS
                        .iter()
                        .any(|(open, _)| open.starts_with(trimmed))
                    {
                        break;
                    }
                    out.text.push_str(&self.buffer);
                    self.buffer.clear();
                    self.state = IntentParseState::Done;
                    break;
                }
                IntentParseState::BufferingBody => {
                    let (open_tag, close_tag) = self.active_tags.unwrap_or(INTENT_TAG_PAIRS[0]);
                    if let Some(close_idx) = self.buffer.find(close_tag) {
                        let raw_intent = self.buffer[..close_idx].trim();
                        if !raw_intent.is_empty() {
                            out.intent = Some(raw_intent.chars().take(MAX_INTENT_CHARS).collect());
                        }
                        let after = &self.buffer[close_idx + close_tag.len()..];
                        self.buffer = after.to_string();
                        self.state = IntentParseState::TrimmingAfterClose;
                        continue;
                    }
                    if self.buffer.len() > MAX_INTENT_TAG_BYTES {
                        out.text.push_str(open_tag);
                        out.text.push_str(&self.buffer);
                        self.buffer.clear();
                        self.active_tags = None;
                        self.state = IntentParseState::Done;
                    }
                    break;
                }
                IntentParseState::TrimmingAfterClose => {
                    let after = self.buffer.trim_start();
                    if after.is_empty() {
                        self.buffer.clear();
                        break;
                    }
                    out.text.push_str(after);
                    self.buffer.clear();
                    self.active_tags = None;
                    self.state = IntentParseState::Done;
                    break;
                }
                IntentParseState::Done => break,
            }
        }
        out
    }

    /// 流结束时冲刷仍停留在探测/未闭合缓冲区的原始文本，避免内容丢失。
    pub fn finish(&mut self) -> String {
        let flushed = match self.state {
            IntentParseState::Detecting => std::mem::take(&mut self.buffer),
            IntentParseState::BufferingBody => {
                let open_tag = self.active_tags.map(|(open, _)| open).unwrap_or(INTENT_TAG_PAIRS[0].0);
                format!("{open_tag}{}", std::mem::take(&mut self.buffer))
            }
            IntentParseState::TrimmingAfterClose | IntentParseState::Done => {
                self.buffer.clear();
                String::new()
            }
        };
        self.active_tags = None;
        self.state = IntentParseState::Done;
        flushed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inject_and_extract_intent_preserves_other_arguments() {
        let schema = json!({
            "type": "object",
            "properties": { "query": { "type": "string" } },
            "required": ["query"],
            "additionalProperties": false
        });
        let injected = inject_intent_property(&schema);
        assert_eq!(injected["properties"]["intent"]["type"], "string");
        assert_eq!(injected["properties"]["query"]["type"], "string");

        let (intent, cleaned) =
            extract_and_strip_intent(r#"{"query":"天气","intent":"正在查看天气"}"#);
        assert_eq!(intent.as_deref(), Some("正在查看天气"));
        let parsed: Value = serde_json::from_str(&cleaned).unwrap();
        assert_eq!(parsed["query"], "天气");
        assert!(parsed.get("intent").is_none());
    }

    #[test]
    fn show_cards_builds_feature_card_block_and_dedups_ids() {
        let (reply, block) = execute_ui_tool(
            TOOL_SHOW_CARDS,
            r#"{"cardType":"todo","itemIds":["s1","s2","s1"],"title":"今日待办"}"#,
            1234,
        )
        .expect("show_cards 应成功");
        let parsed: Value = serde_json::from_str(&reply).unwrap();
        assert_eq!(parsed["renderedCount"], 2);
        match block {
            MessageBlock::FeatureCard {
                card_type,
                title,
                item_ids,
                created_at,
                ..
            } => {
                assert_eq!(card_type, "schedule");
                assert_eq!(title.as_deref(), Some("今日待办"));
                assert_eq!(item_ids, vec!["s1".to_string(), "s2".to_string()]);
                assert_eq!(created_at, 1234);
            }
            _ => panic!("应生成 FeatureCard 块"),
        }
    }

    #[test]
    fn fallback_intent_never_returns_empty() {
        assert!(!fallback_tool_intent("builtin-schedule", "list_schedule_occurrences").is_empty());
        assert!(!fallback_tool_intent("srv-weather", "get_weather").is_empty());
        assert!(!fallback_tool_intent("srv-unknown", "").is_empty());
    }

    #[test]
    fn intent_prefix_parser_handles_split_tags_and_plain_text() {
        let mut parser = IntentPrefixParser::new();
        assert_eq!(parser.push("\n<int"), IntentParseOutput::default());
        assert_eq!(parser.push("ent>正在问候"), IntentParseOutput::default());
        assert_eq!(
            parser.push("你</intent>\n你好"),
            IntentParseOutput {
                intent: Some("正在问候你".to_string()),
                text: "你好".to_string(),
            }
        );
        assert_eq!(
            parser.push("，朋友"),
            IntentParseOutput {
                intent: None,
                text: "，朋友".to_string(),
            }
        );
        assert_eq!(parser.finish(), "");

        // 普通文本零延迟原样透传（含非 intent 的 < 开头内容）
        let mut plain = IntentPrefixParser::new();
        assert_eq!(
            plain.push("<div>正文</div>"),
            IntentParseOutput {
                intent: None,
                text: "<div>正文</div>".to_string(),
            }
        );

        // 未闭合标签在 finish 时原样保留，不吞正文
        let mut unclosed = IntentPrefixParser::new();
        assert_eq!(unclosed.push("<intent>未闭合内容"), IntentParseOutput::default());
        assert_eq!(unclosed.finish(), "<intent>未闭合内容");

        // 兼容防御性剥离被模型中文化后的 <意图>...</意图> 标签（含分块到达）
        let mut zh_parser = IntentPrefixParser::new();
        assert_eq!(zh_parser.push("<意"), IntentParseOutput::default());
        assert_eq!(zh_parser.push("图>正在询问你接下来"), IntentParseOutput::default());
        assert_eq!(
            zh_parser.push("想聊什么</意图>\n今天想聊点什么？"),
            IntentParseOutput {
                intent: Some("正在询问你接下来想聊什么".to_string()),
                text: "今天想聊点什么？".to_string(),
            }
        );
        assert_eq!(zh_parser.finish(), "");
    }

    #[test]
    fn send_message_to_user_requires_content_and_intent_in_schema() {
        let defs = tool_definitions();
        let send_message = defs
            .iter()
            .find(|def| def.tool_name == TOOL_SEND_MESSAGE_TO_USER)
            .expect("应包含 send_message_to_user 工具");
        let required = send_message.parameters["required"].as_array().unwrap();
        assert!(required.iter().any(|v| v == "content"));
        assert!(required.iter().any(|v| v == "intent"));
        assert!(is_send_message_tool(TOOL_SEND_MESSAGE_TO_USER));
        assert!(is_send_message_tool(TOOL_SEND_BUBBLE));
    }
}
