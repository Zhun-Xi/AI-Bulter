//! 流式事件 DTO，与前端 `ChatStreamEvent` 一一对应。
//!
//! 事件只是通知：会话与工具轨迹的权威数据始终在后端节点上。

use serde::Serialize;

use crate::store::models::{
    MessageBlock, NodeStatus, SummaryItem, ToolCallStatus, ToolCallView,
};

/// 上下文压缩类型；本阶段只定义事件，压缩本身在后续任务接入。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ContextCompactionKind {
    Micro,
    Summary,
}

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
        /// 本次批量插入的全部用户节点 id（按顺序），首项等于 `user_node_id`。
        user_node_ids: Vec<String>,
    },
    Delta {
        text: String,
    },
    /// 思考增量；前端单独累积到可折叠思考块，不并入正文。
    ReasoningDelta {
        text: String,
    },
    /// 单轮多气泡：开始一个新的正文气泡块。
    #[serde(rename_all = "camelCase")]
    BlockStarted {
        block_id: String,
        created_at: i64,
    },
    /// 单轮多气泡：向指定正文气泡块追加流式文本。
    #[serde(rename_all = "camelCase")]
    BlockDelta {
        block_id: String,
        text: String,
    },
    /// 单轮多气泡/功能卡片：追加一个完整块（如待办功能卡片或工具生成的正文气泡）。
    #[serde(rename_all = "camelCase")]
    BlockAdded {
        block: MessageBlock,
    },
    /// 动态行为摘要：追加一条新的过程摘要项（进入摘要队列与过程抽屉）。
    #[serde(rename_all = "camelCase")]
    SummaryItemAdded {
        item: SummaryItem,
    },
    /// 动态行为摘要：更新已有过程摘要项（例如工具结果返回或正文输出完毕后补全 detail）。
    #[serde(rename_all = "camelCase")]
    SummaryItemUpdated {
        item: SummaryItem,
    },
    #[serde(rename_all = "camelCase")]
    ToolCallStarted {
        tool_call_id: String,
        server_id: String,
        tool_name: String,
    },
    #[serde(rename_all = "camelCase")]
    ToolCallReady {
        tool_call_id: String,
        arguments_json: String,
        #[serde(default)]
        intent: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ToolApprovalRequired {
        tool_call_id: String,
        server_id: String,
        tool_name: String,
        arguments_json: String,
        /// 审批卡展示用摘要；其他工具为 `None`。
        #[serde(default)]
        summary: Option<String>,
        /// 是否允许提供「始终允许」；与 `ToolApprovalRequest` 同源实时下发。
        #[serde(default)]
        can_allow_always: bool,
    },
    #[serde(rename_all = "camelCase")]
    ToolCallFinished {
        tool_call_id: String,
        status: ToolCallStatus,
        result_preview: Option<String>,
        error_message: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ContextCompacted {
        kind: ContextCompactionKind,
        saved_tokens: u64,
    },
    #[serde(rename_all = "camelCase")]
    Done {
        status: NodeStatus,
        content: String,
        /// 与正文分开持久化的思考内容。
        reasoning_content: String,
        tool_calls: Vec<ToolCallView>,
        #[serde(default)]
        blocks: Vec<MessageBlock>,
        #[serde(default)]
        process_items: Vec<SummaryItem>,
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
            user_node_ids: vec!["u1".into(), "u2".into()],
        })
        .unwrap();
        assert_eq!(started["type"], "started");
        assert_eq!(started["requestId"], "r1");
        assert_eq!(started["conversationId"], "c1");
        assert_eq!(started["userNodeId"], "u1");
        assert_eq!(started["assistantNodeId"], "a1");
        assert_eq!(started["userNodeIds"], serde_json::json!(["u1", "u2"]));

        let done = serde_json::to_value(ChatStreamEvent::Done {
            status: NodeStatus::Interrupted,
            content: "半截".into(),
            reasoning_content: "想过".into(),
            tool_calls: Vec::new(),
            blocks: Vec::new(),
            process_items: Vec::new(),
        })
        .unwrap();
        assert_eq!(done["type"], "done");
        assert_eq!(done["status"], "interrupted");
        assert_eq!(done["reasoningContent"], "想过");
        assert_eq!(done["toolCalls"], serde_json::json!([]));

        let delta = serde_json::to_value(ChatStreamEvent::Delta { text: "x".into() }).unwrap();
        assert_eq!(delta["type"], "delta");
        assert_eq!(delta["text"], "x");

        let reasoning =
            serde_json::to_value(ChatStreamEvent::ReasoningDelta { text: "想".into() }).unwrap();
        assert_eq!(reasoning["type"], "reasoningDelta");
        assert_eq!(reasoning["text"], "想");
    }

    #[test]
    fn tool_events_serialize_as_specified() {
        let started = serde_json::to_value(ChatStreamEvent::ToolCallStarted {
            tool_call_id: "call_1".into(),
            server_id: "builtin-echo".into(),
            tool_name: "echo".into(),
        })
        .unwrap();
        assert_eq!(started["type"], "toolCallStarted");
        assert_eq!(started["toolCallId"], "call_1");
        assert_eq!(started["serverId"], "builtin-echo");
        assert_eq!(started["toolName"], "echo");

        let ready = serde_json::to_value(ChatStreamEvent::ToolCallReady {
            tool_call_id: "call_1".into(),
            arguments_json: "{\"text\":\"hi\"}".into(),
            intent: Some("测试回显".into()),
        })
        .unwrap();
        assert_eq!(ready["type"], "toolCallReady");
        assert_eq!(ready["argumentsJson"], "{\"text\":\"hi\"}");

        let required = serde_json::to_value(ChatStreamEvent::ToolApprovalRequired {
            tool_call_id: "call_1".into(),
            server_id: "builtin-echo".into(),
            tool_name: "echo".into(),
            arguments_json: "{}".into(),
            summary: Some("删除记忆：用户不吃香菜".into()),
            can_allow_always: false,
        })
        .unwrap();
        assert_eq!(required["type"], "toolApprovalRequired");
        assert_eq!(required["toolCallId"], "call_1");
        assert_eq!(required["summary"], "删除记忆：用户不吃香菜");
    assert_eq!(required["canAllowAlways"], false);

        let finished = serde_json::to_value(ChatStreamEvent::ToolCallFinished {
            tool_call_id: "call_1".into(),
            status: ToolCallStatus::Denied,
            result_preview: None,
            error_message: Some("用户拒绝".into()),
        })
        .unwrap();
        assert_eq!(finished["type"], "toolCallFinished");
        assert_eq!(finished["status"], "denied");
        assert!(finished["resultPreview"].is_null());
        assert_eq!(finished["errorMessage"], "用户拒绝");

        let compacted = serde_json::to_value(ChatStreamEvent::ContextCompacted {
            kind: ContextCompactionKind::Summary,
            saved_tokens: 128,
        })
        .unwrap();
        assert_eq!(compacted["type"], "contextCompacted");
        assert_eq!(compacted["kind"], "summary");
        assert_eq!(compacted["savedTokens"], 128);
    }
}
