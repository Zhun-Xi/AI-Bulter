//! 提示词装配。
//!
//! 会话树是唯一权威：这里只从活跃路径派生请求消息，不写入任何状态。
//! 助手节点的工具轨迹存在 `generation_meta.protocol_messages`，装配时先按顺序展开，
//! 再追加该节点的最终文本，从而完整回放协议。

use chrono::Local;

use crate::memory::prompt::{MEMORY_PROMPT_VERSION, MEMORY_USAGE_PROMPT};
use crate::store::models::{ChatRole, ConversationNode};

use super::provider::{ChatMessage, ChatMessageMedia};

/// 系统提示词版本；与记忆规则版本保持一致，避免两处常量漂移。
pub const DEFAULT_PROMPT_VERSION: &str = MEMORY_PROMPT_VERSION;

/// 内置记忆库停用时的替代提示：不得承诺记忆能力，并给出启用入口。
pub const MEMORY_DISABLED_PROMPT: &str = "内置记忆库已停用：当前没有记忆检索或写入工具。\
不要承诺「查一下记忆」或「我记住了」，也不要假装调用记忆工具；\
用户要求记住或忘记某些内容时，告知需要在 设置 → MCP 中启用内置记忆库。";

/// 固定的身份与表达约束；日期与工具约定由 [`build_system_prompt`] 动态拼接。
pub const DEFAULT_SYSTEM_PROMPT: &str = "你是 AI-Bulter，一个服务于单用户的个人记忆型助手。\
回答保持简洁、直接，先给结论再补充必要说明。\
不要编造任何记忆或事实；信息不足时明确说明，并询问用户。\
除非用户要求，不要输出与当前问题无关的客套话。";

/// 工具使用约定：只在展开工具后才有意义，但恒常出现不改变纯文本对话的行为。
const TOOL_USAGE_PROMPT: &str = "工具使用约定：\
先判断当前问题是否真的需要调用工具，能直接回答就不要调用；\
调用工具时参数必须是合法 JSON，字段名与类型要符合工具定义；\
不要臆造工具结果，也不要假装已经调用过工具；\
工具返回错误时据实说明，不要编造成功的输出；\
正文里声称要操作 N 个对象（删除、修改、完成等）时，必须实际产生 N 个对应工具调用；\
无法或没有产生某个调用时，不要把它写进「准备执行」的清单，改在结果说明里讲清未执行的原因；\
如果部分工具调用被拒绝或失败，必须逐个说明哪些已完成、哪些没有，不能让用户以为全部成功。";

/// 拼接本次请求的系统提示词：身份约束 + 当前本地日期 + 工具使用约定 + 记忆规则。
///
/// 日期只精确到天：system 前缀逐分钟变化会击穿厂商的 prompt 前缀缓存，
/// 而「把召回移出 system」的初衷正是保持前缀稳定。日期仍保留，供相对时间换算。
/// `memory_enabled` 决定追加记忆使用规则还是停用说明。
pub fn build_system_prompt(memory_enabled: bool) -> String {
    let now = Local::now();
    let memory_prompt = if memory_enabled {
        MEMORY_USAGE_PROMPT
    } else {
        MEMORY_DISABLED_PROMPT
    };
    format!(
        "{DEFAULT_SYSTEM_PROMPT}\n\n当前本地日期：{}。\n\n{TOOL_USAGE_PROMPT}\n\n{memory_prompt}",
        now.format("%Y-%m-%d %A")
    )
}

/// 无压缩装配入口：从活跃路径派生请求消息，首条固定为系统提示词。
pub fn build_chat_messages(path_nodes: &[ConversationNode]) -> Vec<ChatMessage> {
    build_request_messages(path_nodes, true)
}

/// 把活跃路径装配成请求消息。
///
/// - 普通节点直接使用 `content`；
/// - 助手节点先展开 `generation_meta.protocol_messages`，再追加非空的最终文本；
/// - 内容为空的普通节点跳过（流式中的占位节点不进入请求）。
pub fn build_request_messages(
    path_nodes: &[ConversationNode],
    memory_enabled: bool,
) -> Vec<ChatMessage> {
    let mut messages = Vec::with_capacity(path_nodes.len() + 1);
    messages.push(system_message(memory_enabled));

    for node in path_nodes {
        if node.role == ChatRole::Assistant {
            let protocol_messages = protocol_messages_of(node);
            if !protocol_messages.is_empty() {
                messages.extend(protocol_messages);
                if !node.content.trim().is_empty() {
                    messages.push(ChatMessage {
                        role: ChatRole::Assistant,
                        content: Some(node.content.clone()),
                        media: Vec::new(),
                        tool_calls: None,
                        tool_call_id: None,
                    });
                }
                continue;
            }
        }
        let content = wire_content(node);
        if content.trim().is_empty() {
            continue;
        }
        messages.push(ChatMessage {
            role: node.role,
            content: Some(content),
            media: media_of(node),
            tool_calls: None,
            tool_call_id: None,
        });
    }
    messages
}

/// 收集节点上的图片/视频附件，转成 provider 可编码的媒体载荷。
///
/// 只有源文件仍可读时才带上；文件被移动/删除则跳过，不阻塞整轮请求。
fn media_of(node: &ConversationNode) -> Vec<ChatMessageMedia> {
    let mut media = Vec::new();
    for attachment in &node.attachments {
        if attachment.kind == "text" {
            continue;
        }
        let (Some(path), Some(mime_type)) =
            (attachment.source_path.as_ref(), attachment.mime_type.as_ref())
        else {
            continue;
        };
        match std::fs::read(path) {
            Ok(bytes) => media.push(ChatMessageMedia {
                kind: attachment.kind.clone(),
                mime_type: mime_type.clone(),
                data_base64: crate::commands::document::base64_encode(&bytes),
            }),
            Err(err) => {
                tracing::warn!(
                    path = %path,
                    error = %err,
                    "图片/视频附件已不可读，本轮跳过该媒体"
                );
            }
        }
    }
    media
}

/// 用户消息携带附件时：
/// - 文档附件把提取文本追加到正文（既有行为）；
/// - 图片/视频只用文件名占位，真实字节由 `media_of` 交给 provider 编码。
fn wire_content(node: &ConversationNode) -> String {
    if node.attachments.is_empty() {
        return node.content.clone();
    }
    let mut content = node.content.clone();
    for attachment in &node.attachments {
        content.push_str("\n\n【附件：");
        content.push_str(&attachment.name);
        if attachment.kind == "text" {
            content.push_str("】\n");
            content.push_str(&attachment.text);
        } else {
            content.push_str("】（图片/视频，见多模态内容）");
        }
    }
    content
}

fn system_message(memory_enabled: bool) -> ChatMessage {
    ChatMessage {
        role: ChatRole::System,
        content: Some(build_system_prompt(memory_enabled)),
        media: Vec::new(),
        tool_calls: None,
        tool_call_id: None,
    }
}

/// 展开节点的协议中间消息；格式不符的条目只跳过并记日志，不阻塞整轮请求。
fn protocol_messages_of(node: &ConversationNode) -> Vec<ChatMessage> {
    let Some(raw_messages) = node
        .generation_meta
        .get("protocol_messages")
        .and_then(|value| value.as_array())
    else {
        return Vec::new();
    };
    let mut messages = Vec::with_capacity(raw_messages.len());
    for value in raw_messages {
        match serde_json::from_value::<ChatMessage>(value.clone()) {
            Ok(message) => messages.push(message),
            Err(err) => {
                tracing::warn!(
                    node_id = %node.id,
                    error = %err,
                    "协议消息格式不合法，已跳过"
                );
            }
        }
    }
    messages
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::models::{ConversationAttachment, NodeOrigin, NodeStatus};

    fn node(id: &str, role: ChatRole, content: &str) -> ConversationNode {
        ConversationNode {
            id: id.into(),
            conversation_id: "c1".into(),
            parent_id: None,
            role,
            content: content.into(),
            reasoning_content: String::new(),
            status: NodeStatus::Complete,
            origin: NodeOrigin::Generated,
            copied_from_node_id: None,
            tool_calls: vec![],
            attachments: vec![],
            error_message: None,
            generation_meta: serde_json::json!({}),
            created_at: 0,
            updated_at: 0,
            seq: 1,
        }
    }

    fn protocol_node(id: &str, content: &str) -> ConversationNode {
        let mut node = node(id, ChatRole::Assistant, content);
        node.generation_meta = serde_json::json!({
            "protocol_messages": [
                {
                    "role": "assistant",
                    "content": null,
                    "tool_calls": [
                        { "id": "call_1", "name": "builtin-echo__echo", "arguments": "{\"text\":\"hi\"}" }
                    ],
                    "tool_call_id": null
                },
                {
                    "role": "tool",
                    "content": "hi",
                    "tool_calls": null,
                    "tool_call_id": "call_1"
                }
            ]
        });
        node
    }

    #[test]
    fn build_messages_prepends_system_prompt_and_skips_empty_nodes() {
        let nodes = vec![
            node("n1", ChatRole::User, "你好"),
            node("n2", ChatRole::Assistant, ""),
            node("n3", ChatRole::Assistant, "在的"),
        ];
        let messages = build_chat_messages(&nodes);
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[0].role, ChatRole::System);
        assert_eq!(messages[1].content.as_deref(), Some("你好"));
        assert_eq!(messages[2].content.as_deref(), Some("在的"));
    }

    #[test]
    fn user_attachments_are_appended_to_wire_content() {
        let mut user = node("u1", ChatRole::User, "总结一下");
        user.attachments = vec![ConversationAttachment {
            name: "需求.docx".into(),
            text: "正文内容".into(),
            source_path: None,
            kind: "text".into(),
            mime_type: None,
        }];
        let messages = build_chat_messages(&[user]);
        let content = messages[1].content.as_deref().expect("应有用户消息");
        assert!(content.starts_with("总结一下"));
        assert!(content.contains("【附件：需求.docx】"));
        assert!(content.contains("正文内容"));
    }

    #[test]
    fn user_attachment_with_empty_content_still_produces_message() {
        let mut user = node("u1", ChatRole::User, "");
        user.attachments = vec![ConversationAttachment {
            name: "a.txt".into(),
            text: "文件正文".into(),
            source_path: None,
            kind: "text".into(),
            mime_type: None,
        }];
        let messages = build_chat_messages(&[user]);
        assert_eq!(messages.len(), 2);
        assert!(messages[1].content.as_deref().unwrap().contains("文件正文"));
    }

    #[test]
    fn system_prompt_contains_datetime_and_tool_conventions() {
        let messages = build_chat_messages(&[]);
        let system = messages[0].content.as_deref().expect("应有系统提示词");
        assert!(system.contains("当前本地日期"));
        assert!(system.contains("合法 JSON"));
        assert!(system.contains("不要臆造工具结果"));
        assert!(system.contains("长期记忆使用规则"));
        assert!(system.contains("search_memory"));
        assert_eq!(DEFAULT_PROMPT_VERSION, "memory-v2");
    }

    #[test]
    fn enabled_memory_prompt_contains_usage_rules_only() {
        let system = build_system_prompt(true);
        assert!(system.contains("长期记忆使用规则"));
        assert!(system.contains("search_memory"));
        assert!(!system.contains(MEMORY_DISABLED_PROMPT));
        assert!(!system.contains("内置记忆库已停用"));
    }

    #[test]
    fn disabled_memory_prompt_contains_settings_hint_only() {
        let system = build_system_prompt(false);
        assert!(system.contains("内置记忆库已停用"));
        assert!(system.contains("设置 → MCP"));
        assert!(!system.contains("长期记忆使用规则"));
        assert!(!system.contains("search_memory"));
    }

    #[test]
    fn memory_rules_precede_no_concrete_memory_content() {
        let messages = build_chat_messages(&[node("u1", ChatRole::User, "用户对花生过敏")]);
        let system = messages[0].content.as_deref().expect("应有系统提示词");
        assert!(system.contains("delete_memory"));
        assert!(!system.contains("用户对花生过敏"), "系统提示词不得包含具体记忆");
        assert!(!system.contains("【相关长期记忆"));
    }

    #[test]
    fn protocol_messages_are_replayed_before_final_content() {
        let nodes = vec![
            node("u1", ChatRole::User, "问"),
            protocol_node("a1", "最终答复"),
        ];
        let messages = build_chat_messages(&nodes);
        assert_eq!(messages.len(), 5);
        assert_eq!(messages[1].content.as_deref(), Some("问"));
        assert_eq!(messages[2].role, ChatRole::Assistant);
        assert_eq!(messages[2].content, None);
        assert_eq!(messages[2].tool_calls.as_ref().expect("应带工具调用")[0].id, "call_1");
        assert_eq!(messages[3].role, ChatRole::Tool);
        assert_eq!(messages[3].tool_call_id.as_deref(), Some("call_1"));
        assert_eq!(messages[4].role, ChatRole::Assistant);
        assert_eq!(messages[4].content.as_deref(), Some("最终答复"));
    }

    #[test]
    fn protocol_node_with_empty_content_does_not_emit_assistant_text() {
        let nodes = vec![protocol_node("a1", "")];
        let messages = build_chat_messages(&nodes);
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[2].role, ChatRole::Tool);
        assert!(messages.iter().all(|message| {
            message.role != ChatRole::Assistant || message.content.is_some() || message.tool_calls.is_some()
        }));
    }

    #[test]
    fn plain_assistant_node_behavior_is_unchanged() {
        let nodes = vec![
            node("u1", ChatRole::User, "问"),
            node("a1", ChatRole::Assistant, "答"),
        ];
        let messages = build_request_messages(&nodes, true);
        assert_eq!(messages.len(), 3);
        assert!(messages[2].tool_calls.is_none());
        assert!(messages[2].tool_call_id.is_none());
    }
}
