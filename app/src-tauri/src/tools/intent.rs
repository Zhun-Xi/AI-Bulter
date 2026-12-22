//! 工具参数里的 `intent` 字段：注入（见 `tools::projection`）、只读提取、剥离。
//!
//! `intent` 是界面进度摘要用的提示，不属于任何工具的真实参数。对外部 MCP 服务器
//! 必须剥离后再发送，否则严格 Schema 校验会失败。

use serde_json::Value;

pub use crate::tools::projection::INTENT_PROPERTY;

/// 从工具调用参数 JSON 中提取 `intent`，并返回剥离后的参数 JSON。
///
/// 解析失败时原样返回入参：这里只做「顺手清理」，不应成为工具调用失败的原因。
pub fn extract_and_strip_intent(arguments_json: &str) -> (Option<String>, String) {
    let Ok(mut value) = serde_json::from_str::<Value>(arguments_json) else {
        return (None, arguments_json.to_string());
    };
    let Some(map) = value.as_object_mut() else {
        return (None, arguments_json.to_string());
    };
    let intent = map
        .remove(INTENT_PROPERTY)
        .and_then(|value| value.as_str().map(str::trim).map(str::to_string))
        .filter(|text| !text.is_empty());
    let cleaned = serde_json::to_string(&value).unwrap_or_else(|_| arguments_json.to_string());
    (intent, cleaned)
}

/// 只读提取 `intent`，不改动原字符串。流式收口时用于提前填充事件。
pub fn extract_intent(arguments_json: &str) -> Option<String> {
    let value: Value = serde_json::from_str(arguments_json).ok()?;
    value
        .as_object()?
        .get(INTENT_PROPERTY)?
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_removes_intent_and_keeps_other_arguments() {
        let (intent, stripped) =
            extract_and_strip_intent(r#"{"query":"花生","intent":"正在查记忆"}"#);
        assert_eq!(intent.as_deref(), Some("正在查记忆"));
        let parsed: Value = serde_json::from_str(&stripped).expect("应仍是合法 JSON");
        assert_eq!(parsed, serde_json::json!({"query": "花生"}));
    }

    #[test]
    fn strip_without_intent_is_identity() {
        let (intent, stripped) = extract_and_strip_intent(r#"{"text":"hi"}"#);
        assert!(intent.is_none());
        assert_eq!(
            serde_json::from_str::<Value>(&stripped).expect("合法 JSON"),
            serde_json::json!({"text": "hi"})
        );
    }

    #[test]
    fn invalid_json_is_returned_verbatim() {
        let (intent, stripped) = extract_and_strip_intent("not-json");
        assert!(intent.is_none());
        assert_eq!(stripped, "not-json");
    }

    #[test]
    fn blank_intent_is_treated_as_absent() {
        let (intent, stripped) = extract_and_strip_intent(r#"{"intent":"   "}"#);
        assert!(intent.is_none());
        assert_eq!(
            serde_json::from_str::<Value>(&stripped).expect("合法 JSON"),
            serde_json::json!({})
        );
    }

    #[test]
    fn extract_intent_is_read_only() {
        let raw = r#"{"intent":"正在整理","content":"正文"}"#;
        assert_eq!(extract_intent(raw).as_deref(), Some("正在整理"));
        assert_eq!(extract_intent(r#"{"content":"正文"}"#), None);
        assert_eq!(extract_intent("not-json"), None);
    }
}
