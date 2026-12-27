//! 内置 Time provider：查询当前本地时间。
//!
//! 系统提示词只带精确到天的日期（逐分钟变化会击穿厂商 prompt 前缀缓存），
//! 模型需要「现在几点」「今天星期几」或做相对时间换算时，用本工具现查。
//!
//! 本工具只读系统时钟、无任何外部副作用，属于产品形态本身：不进 `plugins`
//! 表、不可关闭，恒 `Direct`、恒 `Skip` 审批。

use chrono::{Local, SecondsFormat, TimeZone};
use serde_json::{Value, json};

use crate::prompt::persona::weekday_zh;
use crate::prompt::section::PromptSection;
use crate::tools::builtin::{BuiltinExecuteContext, BuiltinExecuteFuture};
use crate::tools::definition::{
    BuiltinProvider, ToolApprovalSpec, ToolCallResult, ToolDefinition, ToolOrigin,
};

pub const TOOL_NAME: &str = "get_current_time";

/// 工具定义。始终自动放行，不触发审批弹窗。
pub fn tool_definitions() -> Vec<ToolDefinition> {
    vec![
        ToolDefinition::new(
            BuiltinProvider::Time.server_id(),
            TOOL_NAME,
            "查询当前的本地日期与时间（精确到秒，含星期与时区偏移）。\
需要知道现在几点、今天/明天是哪天或做相对时间换算时调用，不要凭猜测给出当前时间。",
            parameters(),
            ToolOrigin::Builtin(BuiltinProvider::Time),
        )
        .with_approval(ToolApprovalSpec::SKIP)
        .with_search_hint("查询当前日期和时间"),
    ]
}

/// 参数 Schema：唯一来源。本工具不接受任何参数。
pub fn parameters() -> Value {
    json!({
        "type": "object",
        "properties": {},
        "additionalProperties": false
    })
}

/// 不贡献独立系统提示词段落：何时调用已写在工具描述里。
pub fn prompt_sections() -> Vec<PromptSection> {
    Vec::new()
}

/// 统一执行入口：用 `dispatch` 注入的当前时间戳，返回本地时间 JSON。
pub fn execute_tool<'a>(
    context: &'a mut BuiltinExecuteContext<'_>,
    tool_name: &str,
    arguments: Value,
) -> BuiltinExecuteFuture<'a> {
    let now_ms = context.now_ms;
    let result = execute(tool_name, &arguments, now_ms);
    Box::pin(async move {
        let text = result?;
        Ok(ToolCallResult::success(text))
    })
}

/// 执行 Time 工具：返回包含日期、时间、星期、时区偏移与毫秒时间戳的 JSON 文本。
pub fn execute(tool_name: &str, arguments: &Value, now_ms: i64) -> Result<String, String> {
    if tool_name != TOOL_NAME {
        return Err(format!("内置 Time 不支持工具 {tool_name}"));
    }
    let object = arguments
        .as_object()
        .ok_or_else(|| "参数必须是 JSON 对象".to_string())?;
    if let Some(extra) = object.keys().next() {
        return Err(format!(
            "本工具不接受参数，请传入空对象 {{}}（收到 {extra}）"
        ));
    }

    let local = Local
        .timestamp_millis_opt(now_ms)
        .single()
        .ok_or_else(|| "当前时间戳超出可表示的本地时间范围".to_string())?;
    let date = local.format("%Y-%m-%d").to_string();
    let time = local.format("%H:%M:%S").to_string();
    let weekday = weekday_zh(local.format("%A").to_string().as_str());
    let utc_offset = local.format("%:z").to_string();
    let datetime = format!("{date} {time}");

    Ok(json!({
        "datetime": datetime,
        "date": date,
        "time": time,
        "weekday": weekday,
        "utcOffset": utc_offset,
        "iso": local.to_rfc3339_opts(SecondsFormat::Secs, false),
        "timestampMs": now_ms,
    })
    .to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_MS: i64 = 1_797_000_000_000;

    #[test]
    fn definition_is_always_allowed_and_direct() {
        let definitions = tool_definitions();
        assert_eq!(definitions.len(), 1);
        let definition = &definitions[0];
        assert_eq!(definition.server_id, "builtin-time");
        assert_eq!(definition.tool_name, "get_current_time");
        assert_eq!(definition.model_name, "builtin-time__get_current_time");
        assert_eq!(definition.approval, ToolApprovalSpec::SKIP);
        assert!(!definition.approval.needs_approval);
        assert_eq!(definition.exposure, crate::tools::ToolExposure::Direct);
        assert!(!definition.stop_turn_on_success);
        assert!(definition.search_hint.is_some());
    }

    #[test]
    fn parameters_are_an_empty_strict_object() {
        let parameters = parameters();
        assert_eq!(parameters["type"], "object");
        assert_eq!(parameters["properties"], json!({}));
        assert_eq!(parameters["additionalProperties"], false);
    }

    #[test]
    fn execute_formats_local_time_fields() {
        let text = execute("get_current_time", &json!({}), SAMPLE_MS).expect("应成功");
        let value: Value = serde_json::from_str(&text).expect("应为 JSON");
        let expected = Local
            .timestamp_millis_opt(SAMPLE_MS)
            .single()
            .expect("合法时间戳");

        assert_eq!(value["date"], expected.format("%Y-%m-%d").to_string());
        assert_eq!(value["time"], expected.format("%H:%M:%S").to_string());
        assert_eq!(
            value["weekday"],
            weekday_zh(expected.format("%A").to_string().as_str())
        );
        assert_eq!(value["utcOffset"], expected.format("%:z").to_string());
        assert_eq!(
            value["datetime"],
            format!(
                "{} {}",
                expected.format("%Y-%m-%d"),
                expected.format("%H:%M:%S")
            )
        );
        assert_eq!(value["timestampMs"], SAMPLE_MS);
        let iso = value["iso"].as_str().expect("iso 应为字符串");
        assert!(iso.contains('T'), "iso 应为 RFC3339 形式: {iso}");
        let offset = value["utcOffset"].as_str().expect("utcOffset 应为字符串");
        assert!(iso.contains(offset), "iso 应携带时区偏移: {iso}");
    }

    #[test]
    fn execute_reports_bad_tool_and_arguments() {
        assert!(
            execute("other", &json!({}), SAMPLE_MS)
                .unwrap_err()
                .contains("不支持")
        );
        assert!(
            execute(TOOL_NAME, &json!([]), SAMPLE_MS)
                .unwrap_err()
                .contains("JSON 对象")
        );
        assert!(
            execute(TOOL_NAME, &json!({"timezone": "UTC"}), SAMPLE_MS)
                .unwrap_err()
                .contains("不接受参数")
        );
    }

    #[test]
    fn no_prompt_sections() {
        assert!(prompt_sections().is_empty());
    }
}
