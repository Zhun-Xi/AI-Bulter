//! 内置 Echo provider：联调用的原样回显工具。
//!
//! Schema 只在 `<builtin_provider>` 这一处定义，`tool_definitions()` 与
//! `McpManager::list_tools` 都读它，避免同一份参数定义写两遍后互相漂移。

use serde_json::{Value, json};

use crate::prompt::section::PromptSection;
use crate::tools::builtin::{BuiltinExecuteContext, BuiltinExecuteFuture};
use crate::tools::definition::{
    BuiltinProvider, ToolApprovalSpec, ToolCallResult, ToolDefinition, ToolOrigin,
};

pub const TOOL_NAME: &str = "echo";

/// 工具定义。
pub fn tool_definitions() -> Vec<ToolDefinition> {
    vec![
        ToolDefinition::new(
            crate::tools::definition::BuiltinProvider::Echo.server_id(),
            TOOL_NAME,
            "原样返回 text，用于联调工具调用链路",
            parameters(),
            ToolOrigin::Builtin(BuiltinProvider::Echo),
        )
        .with_approval(ToolApprovalSpec::ASK)
        .with_search_hint("回显传入的文本"),
    ]
}

/// 参数 Schema：唯一来源。
pub fn parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "text": {
                "type": "string",
                "description": "需要原样返回的文本"
            }
        },
        "required": ["text"],
        "additionalProperties": false
    })
}

/// Echo 不贡献系统提示词段落。
pub fn prompt_sections() -> Vec<PromptSection> {
    Vec::new()
}

/// 统一执行入口：忽略上下文，按工具名与参数执行。
pub fn execute_tool<'a>(
    _context: &'a mut BuiltinExecuteContext<'_>,
    tool_name: &str,
    arguments: Value,
) -> BuiltinExecuteFuture<'a> {
    let result = execute(tool_name, &arguments);
    Box::pin(async move {
        let text = result?;
        Ok(ToolCallResult::success(text))
    })
}

/// 执行 Echo 工具。参数缺失或类型不符时返回可读错误，不 panic。
pub fn execute(tool_name: &str, arguments: &Value) -> Result<String, String> {
    if tool_name != TOOL_NAME {
        return Err(format!("内置 Echo 不支持工具 {tool_name}"));
    }
    let object = arguments
        .as_object()
        .ok_or_else(|| "参数必须是 JSON 对象".to_string())?;
    let text = object
        .get("text")
        .ok_or_else(|| "缺少必需参数 text".to_string())?;
    text.as_str()
        .map(str::to_string)
        .ok_or_else(|| "参数 text 必须是字符串".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::AllowAlways;

    #[test]
    fn definition_matches_legacy_schema() {
        let definitions = tool_definitions();
        assert_eq!(definitions.len(), 1);
        let definition = &definitions[0];
        assert_eq!(definition.server_id, "builtin-echo");
        assert_eq!(definition.tool_name, "echo");
        assert_eq!(definition.model_name, "builtin-echo__echo");
        assert_eq!(definition.parameters, parameters());
        assert_eq!(definition.approval, ToolApprovalSpec::ASK);
        assert_eq!(definition.approval.allow_always, AllowAlways::Persistent);
        assert!(!definition.stop_turn_on_success);
    }

    #[test]
    fn parameters_are_exact() {
        let parameters = parameters();
        assert_eq!(parameters["type"], "object");
        assert_eq!(parameters["properties"]["text"]["type"], "string");
        assert_eq!(parameters["required"], json!(["text"]));
        assert_eq!(parameters["additionalProperties"], false);
    }

    #[test]
    fn execute_returns_text_verbatim() {
        let arguments = json!({ "text": "你好，MCP" });
        assert_eq!(execute("echo", &arguments).as_deref(), Ok("你好，MCP"));
    }

    #[test]
    fn execute_reports_missing_and_wrong_type() {
        assert!(execute("echo", &json!({})).unwrap_err().contains("text"));
        assert!(execute("echo", &json!({ "text": 42 }))
            .unwrap_err()
            .contains("字符串"));
        assert!(execute("echo", &json!("文本"))
            .unwrap_err()
            .contains("JSON 对象"));
        assert!(execute("other", &json!({})).unwrap_err().contains("不支持"));
    }
}
