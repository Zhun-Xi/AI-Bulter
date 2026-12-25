//! 工具定义与工具调用 DTO：注册表的输入、调用入参与执行结果。

use serde::{Deserialize, Serialize};

use crate::store::models::MessageBlock;
use crate::tools::naming;

const BUILTIN_ECHO_SERVER_ID: &str = "builtin-echo";
const BUILTIN_ECHO_TOOL_NAME: &str = "echo";

/// 工具来源：进程内内置工具，或某个已启用的 MCP 服务器。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ToolSource {
    Builtin,
    Mcp,
}

/// 一个可供模型调用的工具。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDefinition {
    /// MCP 服务器 id；内置工具为固定的内置服务器 id。
    pub server_id: String,
    /// 服务器上报的原始工具名，用于回查实际执行入口。
    pub tool_name: String,
    /// 发给模型的规范化工具名，保证全局唯一。
    pub model_name: String,
    pub description: String,
    /// JSON Schema 形式的参数定义。
    pub parameters: serde_json::Value,
    pub source: ToolSource,
}

/// 一次工具调用的入参（由模型返回的工具调用派生）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallRequest {
    /// 工具调用 id，与协议层的 tool_call_id 一致。
    pub id: String,
    pub server_id: String,
    /// 原始工具名。
    pub tool_name: String,
    /// 模型看到的规范化工具名，用于反查与审批规则。
    pub model_name: String,
    pub arguments_json: String,
}

/// 一次工具调用的执行结果，错误也以结果形式回填给模型。
/// 内部工具可附带消息块（如交互工具的正文气泡/功能卡片）；外部 MCP 结果只含文本。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallResult {
    pub ok: bool,
    pub content: String,
    pub is_error: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blocks: Vec<MessageBlock>,
}

impl ToolCallResult {
    pub fn success(content: String) -> Self {
        Self::success_with_blocks(content, Vec::new())
    }

    pub fn success_with_blocks(content: String, blocks: Vec<MessageBlock>) -> Self {
        Self {
            ok: true,
            content,
            is_error: false,
            blocks,
        }
    }

    pub fn failure(message: String) -> Self {
        Self {
            ok: false,
            content: message,
            is_error: true,
            blocks: Vec::new(),
        }
    }
}

/// 内置 Echo 工具：原样返回传入的 text，用于联调工具循环。
pub fn build_builtin_echo_definition() -> ToolDefinition {
    ToolDefinition {
        server_id: BUILTIN_ECHO_SERVER_ID.to_string(),
        tool_name: BUILTIN_ECHO_TOOL_NAME.to_string(),
        model_name: naming::build_model_name(BUILTIN_ECHO_SERVER_ID, BUILTIN_ECHO_TOOL_NAME),
        description: "原样返回 text，用于联调工具调用链路".to_string(),
        parameters: serde_json::json!({
            "type": "object",
            "properties": {
                "text": {
                    "type": "string",
                    "description": "需要原样返回的文本"
                }
            },
            "required": ["text"],
            "additionalProperties": false
        }),
        source: ToolSource::Builtin,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_echo_definition_matches_schema() {
        let definition = build_builtin_echo_definition();
        assert_eq!(definition.server_id, "builtin-echo");
        assert_eq!(definition.tool_name, "echo");
        assert_eq!(definition.model_name, "builtin-echo__echo");
        assert_eq!(definition.source, ToolSource::Builtin);
        assert!(!definition.description.is_empty());

        let parameters = &definition.parameters;
        assert_eq!(parameters["type"], "object");
        assert_eq!(parameters["properties"]["text"]["type"], "string");
        assert_eq!(parameters["required"], serde_json::json!(["text"]));
        assert_eq!(parameters["additionalProperties"], false);
    }

    #[test]
    fn tool_source_serializes_as_camel_case() {
        assert_eq!(
            serde_json::to_value(ToolSource::Builtin).expect("序列化失败"),
            serde_json::json!("builtin")
        );
        assert_eq!(
            serde_json::to_value(ToolSource::Mcp).expect("序列化失败"),
            serde_json::json!("mcp")
        );
    }

    #[test]
    fn tool_call_result_marks_failure_as_error() {
        let success = ToolCallResult::success("ok".into());
        assert!(success.ok);
        assert!(!success.is_error);

        let failure = ToolCallResult::failure("boom".into());
        assert!(!failure.ok);
        assert!(failure.is_error);
        assert_eq!(failure.content, "boom");
        assert!(failure.blocks.is_empty());

        let block = MessageBlock::Text {
            id: "b1".into(),
            content: "你好".into(),
            created_at: 1,
        };
        let with_blocks = ToolCallResult::success_with_blocks("ok".into(), vec![block.clone()]);
        assert!(with_blocks.ok);
        assert_eq!(with_blocks.blocks, vec![block]);
    }
}
