//! 内置 Echo MCP：进程内执行，走与外部 MCP 相同的工具目录与调用入口。
//!
//! 仅支持 `echo` 工具：原样返回参数中的 `text`，用于联调工具调用链路。

use serde_json::Value;

use crate::mcp::config::McpToolInfo;

pub const PROVIDER: &str = "echo";
pub const TOOL_NAME: &str = "echo";

pub fn tool_info() -> McpToolInfo {
    McpToolInfo {
        name: TOOL_NAME.to_string(),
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
    }
}

/// 执行 Echo 工具。参数缺失或类型不符时返回可读错误，不 panic。
pub fn execute(arguments: &Value) -> Result<String, String> {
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

    #[test]
    fn tool_info_exposes_echo_with_exact_parameters() {
        let info = tool_info();
        assert_eq!(info.name, "echo");
        assert!(!info.description.is_empty());

        let parameters = &info.parameters;
        assert_eq!(parameters["type"], "object");
        assert_eq!(parameters["properties"]["text"]["type"], "string");
        assert_eq!(parameters["required"], serde_json::json!(["text"]));
        assert_eq!(parameters["additionalProperties"], false);
    }

    #[test]
    fn execute_returns_text_verbatim() {
        let arguments = serde_json::json!({ "text": "你好，MCP" });
        assert_eq!(execute(&arguments).as_deref(), Ok("你好，MCP"));
    }

    #[test]
    fn execute_reports_missing_and_wrong_type() {
        let missing = serde_json::json!({});
        assert!(execute(&missing).unwrap_err().contains("text"));

        let wrong_type = serde_json::json!({ "text": 42 });
        assert!(execute(&wrong_type).unwrap_err().contains("字符串"));

        let not_object = serde_json::json!("文本");
        assert!(execute(&not_object).unwrap_err().contains("JSON 对象"));
    }
}
