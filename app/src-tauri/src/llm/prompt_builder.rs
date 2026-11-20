//! 提示词装配。
//!
//! 阶段一使用固定系统提示词。阶段二将在此处叠加人格卡片与记忆召回片段，
//! 调用方接口保持不变（只传"节点路径"）。

use crate::store::models::{ChatRole, ConversationNode};

use super::provider::ChatMessage;

pub const DEFAULT_PROMPT_VERSION: &str = "phase1-v1";

pub const DEFAULT_SYSTEM_PROMPT: &str = "你是 AI-Bulter，一个服务于单用户的个人记忆型助手。\
回答保持简洁、直接，先给结论再补充必要说明。\
不要编造任何记忆或事实；信息不足时明确说明，并询问用户。\
除非用户要求，不要输出与当前问题无关的客套话。";

/// 把活跃路径上的节点装配成请求消息，首条固定为系统提示词。
pub fn build_chat_messages(path_nodes: &[ConversationNode]) -> Vec<ChatMessage> {
    let mut messages = Vec::with_capacity(path_nodes.len() + 1);
    messages.push(ChatMessage {
        role: ChatRole::System,
        content: DEFAULT_SYSTEM_PROMPT.to_string(),
    });
    for node in path_nodes {
        if node.content.trim().is_empty() {
            continue;
        }
        messages.push(ChatMessage {
            role: node.role,
            content: node.content.clone(),
        });
    }
    messages
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::models::{NodeOrigin, NodeStatus};

    fn node(id: &str, role: ChatRole, content: &str) -> ConversationNode {
        ConversationNode {
            id: id.into(),
            conversation_id: "c1".into(),
            parent_id: None,
            role,
            content: content.into(),
            status: NodeStatus::Complete,
            origin: NodeOrigin::Generated,
            copied_from_node_id: None,
            tool_calls: vec![],
            error_message: None,
            generation_meta: serde_json::json!({}),
            created_at: 0,
            updated_at: 0,
            seq: 1,
        }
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
        assert_eq!(messages[1].content, "你好");
        assert_eq!(messages[2].content, "在的");
    }
}
