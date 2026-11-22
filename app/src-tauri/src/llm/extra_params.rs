//! 用户自定义额外请求参数：校验、序列化为请求体字段。
//!
//! 参数以「键 + 类型 + 文本值」的条目数组保存，避免 JSON 回显丢失数字/布尔类型。
//! 请求骨架字段（model/messages/stream 等）为保留键，保存时直接拒绝而不是静默覆盖：
//! 这些字段由界面与数据库单一持有，允许用户覆盖会破坏协议不变量并形成双权威。

use serde_json::{Map, Value};

use crate::error::{AppError, AppResult};
use crate::store::models::ModelConfigExtraParam;

pub const MAX_EXTRA_PARAMS: usize = 32;
pub const MAX_EXTRA_PARAM_KEY_CHARS: usize = 64;
pub const MAX_EXTRA_PARAM_STRING_CHARS: usize = 4000;
pub const MAX_EXTRA_PARAM_JSON_CHARS: usize = 8000;
pub const MAX_EXTRA_PARAM_JSON_DEPTH: usize = 5;
pub const MAX_EXTRA_PARAMS_TOTAL_CHARS: usize = 16000;

/// 请求骨架与内置推理字段；用户不可通过额外参数覆盖。
pub const RESERVED_BODY_KEYS: &[&str] = &[
    "model",
    "messages",
    "stream",
    "tools",
    "tool_choice",
    "temperature",
    "max_tokens",
    "reasoning_effort",
    "thinking",
    "thinkingConfig",
];

const VALUE_TYPES: &[&str] = &["string", "number", "boolean", "json"];

pub fn is_reserved_body_key(key: &str) -> bool {
    RESERVED_BODY_KEYS
        .iter()
        .any(|reserved| reserved.eq_ignore_ascii_case(key))
}

fn invalid(key: &str, message: impl AsRef<str>) -> AppError {
    AppError::InvalidInput(format!("额外参数「{key}」：{}", message.as_ref()))
}

fn is_valid_key(key: &str) -> bool {
    let mut chars = key.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == '_') {
        return false;
    }
    chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | '-'))
}

fn json_depth(value: &Value) -> usize {
    match value {
        Value::Array(items) => 1 + items.iter().map(json_depth).max().unwrap_or(0),
        Value::Object(entries) => 1 + entries.values().map(json_depth).max().unwrap_or(0),
        _ => 1,
    }
}

/// 把单条参数转换为请求体值。
pub fn coerce_extra_param_value(entry: &ModelConfigExtraParam) -> AppResult<Value> {
    let key = entry.key.trim();
    match entry.value_type.as_str() {
        "string" => {
            let value = entry.value.as_str();
            if value.chars().count() > MAX_EXTRA_PARAM_STRING_CHARS {
                return Err(invalid(
                    key,
                    format!("字符串长度不能超过 {MAX_EXTRA_PARAM_STRING_CHARS} 字符"),
                ));
            }
            Ok(Value::String(value.to_string()))
        }
        "number" => {
            let text = entry.value.trim();
            let number = text
                .parse::<f64>()
                .map_err(|_| invalid(key, "不是合法数字"))?;
            let Some(number) = serde_json::Number::from_f64(number) else {
                return Err(invalid(key, "数字必须是有限值"));
            };
            Ok(Value::Number(number))
        }
        "boolean" => match entry.value.trim().to_ascii_lowercase().as_str() {
            "true" => Ok(Value::Bool(true)),
            "false" => Ok(Value::Bool(false)),
            _ => Err(invalid(key, "布尔值只能是 true 或 false")),
        },
        "json" => {
            let text = entry.value.trim();
            let value: Value =
                serde_json::from_str(text).map_err(|_| invalid(key, "不是合法的 JSON"))?;
            if json_depth(&value) > MAX_EXTRA_PARAM_JSON_DEPTH {
                return Err(invalid(
                    key,
                    format!("JSON 嵌套层级不能超过 {MAX_EXTRA_PARAM_JSON_DEPTH} 层"),
                ));
            }
            let serialized = value.to_string();
            if serialized.chars().count() > MAX_EXTRA_PARAM_JSON_CHARS {
                return Err(invalid(
                    key,
                    format!("JSON 序列化后不能超过 {MAX_EXTRA_PARAM_JSON_CHARS} 字符"),
                ));
            }
            Ok(value)
        }
        other => Err(invalid(
            key,
            format!("类型 {other} 不受支持，可选 {VALUE_TYPES:?}"),
        )),
    }
}

/// 校验并规范化条目；返回可直接落库的版本。
pub fn validate_extra_params(
    entries: &[ModelConfigExtraParam],
) -> AppResult<Vec<ModelConfigExtraParam>> {
    if entries.len() > MAX_EXTRA_PARAMS {
        return Err(AppError::InvalidInput(format!(
            "额外参数最多 {MAX_EXTRA_PARAMS} 项"
        )));
    }
    let mut normalized = Vec::with_capacity(entries.len());
    let mut seen = Vec::new();
    for entry in entries {
        let key = entry.key.trim();
        if key.is_empty() {
            return Err(AppError::InvalidInput("额外参数的键不能为空".into()));
        }
        if key.chars().count() > MAX_EXTRA_PARAM_KEY_CHARS {
            return Err(invalid(
                key,
                format!("键长度不能超过 {MAX_EXTRA_PARAM_KEY_CHARS} 字符"),
            ));
        }
        if !is_valid_key(key) {
            return Err(invalid(
                key,
                "键只能由字母、数字、下划线、点和短横线组成，且需以字母或下划线开头",
            ));
        }
        if is_reserved_body_key(key) {
            return Err(invalid(key, "是内置请求字段，不允许通过额外参数覆盖"));
        }
        if seen.contains(&key) {
            return Err(invalid(key, "键重复"));
        }
        seen.push(key);
        let value_type = entry.value_type.trim().to_ascii_lowercase();
        if !VALUE_TYPES.contains(&value_type.as_str()) {
            return Err(invalid(
                key,
                format!("类型 {value_type} 不受支持，可选 {VALUE_TYPES:?}"),
            ));
        }
        let candidate = ModelConfigExtraParam {
            key: key.to_string(),
            value_type: value_type.clone(),
            value: entry.value.clone(),
        };
        let value = coerce_extra_param_value(&candidate)?;
        // 统一回写规范化文本，保证保存后回显与实际发送一致。
        let value = match value_type.as_str() {
            "number" => value.to_string(),
            "boolean" => value.to_string(),
            "json" => value.to_string(),
            _ => candidate.value,
        };
        normalized.push(ModelConfigExtraParam {
            key: candidate.key,
            value_type,
            value,
        });
    }
    let total_chars: usize = normalized
        .iter()
        .map(|entry| entry.key.chars().count() + entry.value.chars().count())
        .sum();
    if total_chars > MAX_EXTRA_PARAMS_TOTAL_CHARS {
        return Err(AppError::InvalidInput(format!(
            "额外参数总长度不能超过 {MAX_EXTRA_PARAMS_TOTAL_CHARS} 字符"
        )));
    }
    Ok(normalized)
}

/// 写请求体时调用的容错版本：跳过保留键与无法转换的历史坏数据。
pub fn build_body_params(entries: &[ModelConfigExtraParam]) -> Map<String, Value> {
    let mut params = Map::new();
    for entry in entries {
        let key = entry.key.trim();
        if key.is_empty() || is_reserved_body_key(key) {
            continue;
        }
        if let Ok(value) = coerce_extra_param_value(entry) {
            params.insert(key.to_string(), value);
        }
    }
    params
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(key: &str, value_type: &str, value: &str) -> ModelConfigExtraParam {
        ModelConfigExtraParam {
            key: key.into(),
            value_type: value_type.into(),
            value: value.into(),
        }
    }

    #[test]
    fn coerces_each_supported_type() {
        let params = build_body_params(&[
            entry("custom_text", "string", " hello "),
            entry("custom_num", "number", "1.5"),
            entry("custom_flag", "boolean", "TRUE"),
            entry("custom_json", "json", r#"{"a":[1,2]}"#),
        ]);
        assert_eq!(params["custom_text"], " hello ");
        assert_eq!(params["custom_num"], 1.5);
        assert_eq!(params["custom_flag"], true);
        assert_eq!(params["custom_json"], serde_json::json!({"a":[1,2]}));
    }

    #[test]
    fn rejects_reserved_keys_and_duplicates() {
        assert!(validate_extra_params(&[entry("model", "string", "x")]).is_err());
        assert!(validate_extra_params(&[entry("Messages", "string", "x")]).is_err());
        let duplicate = vec![entry("foo", "string", "a"), entry("foo", "number", "1")];
        assert!(validate_extra_params(&duplicate).is_err());
    }

    #[test]
    fn rejects_invalid_names_and_values() {
        assert!(validate_extra_params(&[entry("1bad", "string", "x")]).is_err());
        assert!(validate_extra_params(&[entry("bad key", "string", "x")]).is_err());
        assert!(validate_extra_params(&[entry("ok", "number", "NaN")]).is_err());
        assert!(validate_extra_params(&[entry("ok", "boolean", "yes")]).is_err());
        assert!(validate_extra_params(&[entry("ok", "json", "{")]).is_err());
        assert!(validate_extra_params(&[entry("ok", "float", "1")]).is_err());
    }

    #[test]
    fn rejects_too_deep_json() {
        let deep = r#"{"a":{"b":{"c":{"d":{"e":1}}}}}"#;
        assert!(validate_extra_params(&[entry("ok", "json", deep)]).is_err());
    }

    #[test]
    fn normalizes_value_text_on_save() {
        let normalized = validate_extra_params(&[
            entry(" num ", "number", " 2.50 "),
            entry("flag", "boolean", "True"),
            entry("obj", "json", r#"{ "a" : 1 }"#),
        ])
        .expect("应通过校验");
        assert_eq!(normalized[0].key, "num");
        assert_eq!(normalized[0].value, "2.5");
        assert_eq!(normalized[1].value, "true");
        assert_eq!(normalized[2].value, r#"{"a":1}"#);
    }

    #[test]
    fn build_body_skips_reserved_and_broken_legacy_entries() {
        let params = build_body_params(&[
            entry("stream", "boolean", "false"),
            entry("broken", "number", "abc"),
            entry("ok", "string", "v"),
        ]);
        assert!(!params.contains_key("stream"));
        assert!(!params.contains_key("broken"));
        assert_eq!(params["ok"], "v");
    }
}
