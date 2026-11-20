//! 流式事件 DTO，与前端 `ChatStreamEvent` 一一对应。

use serde::Serialize;

use crate::store::models::NodeStatus;

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ChatStreamEvent {
    #[serde(rename_all = "camelCase")]
    Started {
        request_id: String,
        /// 首条消息可能由后端创建会话，这里回传真实会话 id。
        conversation_id: String,
        user_node_id: String,
        assistant_node_id: String,
    },
    Delta {
        text: String,
    },
    #[serde(rename_all = "camelCase")]
    Done {
        status: NodeStatus,
        content: String,
    },
    Error {
        message: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn events_serialize_with_type_tag_and_camel_case_fields() {
        let started = serde_json::to_value(ChatStreamEvent::Started {
            request_id: "r1".into(),
            conversation_id: "c1".into(),
            user_node_id: "u1".into(),
            assistant_node_id: "a1".into(),
        })
        .unwrap();
        assert_eq!(started["type"], "started");
        assert_eq!(started["requestId"], "r1");
        assert_eq!(started["conversationId"], "c1");
        assert_eq!(started["userNodeId"], "u1");
        assert_eq!(started["assistantNodeId"], "a1");

        let done = serde_json::to_value(ChatStreamEvent::Done {
            status: NodeStatus::Interrupted,
            content: "半截".into(),
        })
        .unwrap();
        assert_eq!(done["type"], "done");
        assert_eq!(done["status"], "interrupted");

        let delta = serde_json::to_value(ChatStreamEvent::Delta { text: "x".into() }).unwrap();
        assert_eq!(delta["type"], "delta");
        assert_eq!(delta["text"], "x");
    }
}
