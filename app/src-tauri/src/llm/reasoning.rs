//! 各厂商「思考强度」参数的方言适配。
//!
//! 传输层只有 OpenAI 兼容的 `chat/completions`，但不同服务商表达推理强度的字段不同：
//! 因此把「方言 + 强度」抽象成配置，写请求体时只输出该方言认识的字段。
//! 未知或缺省一律不写，避免向不支持的网关硬塞字段导致 400。

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::error::{AppError, AppResult};
use crate::store::models::ModelSetting;

/// Anthropic 要求 `budget_tokens` 至少 1024。
const MIN_THINKING_BUDGET: i64 = 1024;

/// 保存配置时允许的方言取值。
pub const ALL_DIALECT_IDS: &[&str] = &["none", "openai", "deepseek", "anthropic", "gemini"];
/// 保存配置时允许的强度取值。
pub const ALL_EFFORT_IDS: &[&str] = &["off", "minimal", "low", "medium", "high", "max"];

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReasoningDialect {
    /// 不发送任何推理字段。
    #[default]
    None,
    Openai,
    Deepseek,
    Anthropic,
    Gemini,
}

impl ReasoningDialect {
    pub fn from_id(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "openai" => Self::Openai,
            "deepseek" => Self::Deepseek,
            "anthropic" => Self::Anthropic,
            "gemini" => Self::Gemini,
            _ => Self::None,
        }
    }

    pub const fn id(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Openai => "openai",
            Self::Deepseek => "deepseek",
            Self::Anthropic => "anthropic",
            Self::Gemini => "gemini",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReasoningEffort {
    /// 不发送思考参数，保持服务端默认行为。
    #[default]
    Off,
    Minimal,
    Low,
    Medium,
    High,
    Max,
}

impl ReasoningEffort {
    pub fn from_id(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "minimal" => Self::Minimal,
            "low" => Self::Low,
            "medium" => Self::Medium,
            "high" => Self::High,
            "max" => Self::Max,
            _ => Self::Off,
        }
    }

    pub const fn id(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Minimal => "minimal",
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Max => "max",
        }
    }

    /// 强度对应的思考预算；`off` 不产生预算。
    pub const fn budget_tokens(self) -> Option<i64> {
        match self {
            Self::Off => None,
            Self::Minimal => Some(1024),
            Self::Low => Some(2048),
            Self::Medium => Some(8192),
            Self::High => Some(16384),
            Self::Max => Some(32768),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReasoningParams {
    pub dialect: ReasoningDialect,
    pub effort: ReasoningEffort,
    /// 显式预算优先于按强度换算（当前界面不暴露，保留给后续精确控制）。
    pub budget_tokens: Option<i64>,
    /// 用户自定义的请求体字段名；`Some` 时跳过内置方言映射，直接写该字段。
    pub custom_param_name: Option<String>,
}

impl ReasoningParams {
    /// 当前强度的 id（`off` / `minimal` / …）；供其他协议（如 Responses）自行映射。
    pub fn effort_id(&self) -> &'static str {
        self.effort.id()
    }

    /// 由配置值构造；方言为 `none` 或强度为 `off` 时返回 `None`（不写任何字段）。
    pub fn from_config(dialect: &str, effort: &str) -> Option<Self> {
        let dialect = ReasoningDialect::from_id(dialect);
        let effort = ReasoningEffort::from_id(effort);
        if dialect == ReasoningDialect::None || effort == ReasoningEffort::Off {
            return None;
        }
        Some(Self {
            dialect,
            effort,
            budget_tokens: None,
            custom_param_name: None,
        })
    }

    /// 把该方言对应的字段写入请求体。
    ///
    /// 若配置了 `custom_param_name`，跳过内置方言映射，直接把当前强度的 id
    /// 写到该字段名下——用于不同厂商对同一语义使用不同字段名的情况。
    pub fn apply_to_body(&self, body: &mut Map<String, Value>) {
        if let Some(name) = self
            .custom_param_name
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
        {
            if self.effort == ReasoningEffort::Off {
                return;
            }
            body.insert(name.to_string(), json!(self.effort.id()));
            return;
        }
        match self.dialect {
            ReasoningDialect::None => {}
            ReasoningDialect::Openai => {
                // OpenAI 只接受 minimal/low/medium/high，`max` 收敛为 high。
                let effort = match self.effort {
                    ReasoningEffort::Off => return,
                    ReasoningEffort::Max => "high",
                    other => other.id(),
                };
                body.insert("reasoning_effort".into(), json!(effort));
            }
            ReasoningDialect::Deepseek => {
                body.insert("thinking".into(), json!({ "type": "enabled" }));
            }
            ReasoningDialect::Anthropic => {
                // 预算必须小于 `max_tokens` 且不小于 1024；无法同时满足时不发送。
                let Some(budget) = self.anthropic_budget(body) else {
                    return;
                };
                body.insert(
                    "thinking".into(),
                    json!({ "type": "enabled", "budget_tokens": budget }),
                );
            }
            ReasoningDialect::Gemini => {
                body.insert(
                    "thinkingConfig".into(),
                    json!({ "thinkingBudget": self.budget() }),
                );
            }
        }
    }

    fn budget(&self) -> i64 {
        self.budget_tokens
            .or_else(|| self.effort.budget_tokens())
            .unwrap_or(MIN_THINKING_BUDGET)
            .max(MIN_THINKING_BUDGET)
    }

    /// Anthropic 要求预算小于 `max_tokens`，否则直接 400；这里按请求上限收敛。
    fn anthropic_budget(&self, body: &Map<String, Value>) -> Option<i64> {
        let budget = self.budget();
        match body.get("max_tokens").and_then(Value::as_i64) {
            Some(max_tokens) if max_tokens <= MIN_THINKING_BUDGET => None,
            Some(max_tokens) => Some(budget.min(max_tokens - 1)),
            None => Some(budget),
        }
    }
}

/// 按「请求覆盖 > 模型默认」解析一次请求的思考参数。
///
/// 方言与默认强度都取自模型级 `ModelSetting`，不读取厂商层设置：
/// 模型没有设置条目时既没有方言也没有默认强度，视作「不发送推理参数」。
/// `supports_reasoning = false` 的模型只接受显式 `off`，其它强度直接拒绝，
/// 避免绕过前端隐藏逻辑硬塞思考参数。
pub fn resolve_reasoning_params(
    setting: Option<&ModelSetting>,
    override_effort: Option<&str>,
    model_label: &str,
) -> AppResult<Option<ReasoningParams>> {
    let override_effort = override_effort
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_ascii_lowercase);
    if let Some(effort) = override_effort.as_deref()
        && !ALL_EFFORT_IDS.contains(&effort)
    {
        return Err(AppError::InvalidInput(format!(
            "思考强度 {effort} 不受支持，可选 {ALL_EFFORT_IDS:?}"
        )));
    }
    let supports_reasoning = setting.is_none_or(|setting| setting.supports_reasoning);
    if !supports_reasoning {
        if override_effort.as_deref().is_some_and(|effort| effort != "off") {
            return Err(AppError::InvalidInput(format!(
                "模型 {model_label} 不支持思考强度设置"
            )));
        }
        return Ok(None);
    }
    let dialect = setting
        .map(|setting| setting.reasoning_dialect.as_str())
        .unwrap_or("none");
    let model_effort = setting
        .and_then(|setting| setting.reasoning_effort.as_deref())
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let effort = override_effort.as_deref().or(model_effort).unwrap_or("off");
    let mut params = ReasoningParams::from_config(dialect, effort);
    // 自定义字段名与内置方言互斥：填了就不再走 dialect 分支。
    if let Some(params) = params.as_mut() {
        params.custom_param_name = setting
            .and_then(|setting| setting.reasoning_param_name.as_deref())
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string);
    }
    Ok(params)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(dialect: ReasoningDialect, effort: ReasoningEffort) -> ReasoningParams {
        ReasoningParams {
            dialect,
            effort,
            budget_tokens: None,
            custom_param_name: None,
        }
    }

    fn body_with_max_tokens(max_tokens: Option<i64>) -> Map<String, Value> {
        let mut body = Map::new();
        body.insert("model".into(), json!("test"));
        if let Some(max_tokens) = max_tokens {
            body.insert("max_tokens".into(), json!(max_tokens));
        }
        body
    }

    #[test]
    fn unknown_dialect_or_effort_sends_nothing() {
        assert!(ReasoningParams::from_config("none", "high").is_none());
        assert!(ReasoningParams::from_config("openai", "off").is_none());
        assert!(ReasoningParams::from_config("bogus", "high").is_none());

        let mut body = body_with_max_tokens(None);
        params(ReasoningDialect::None, ReasoningEffort::High).apply_to_body(&mut body);
        assert!(!body.contains_key("reasoning_effort"));
        assert!(!body.contains_key("thinking"));
        assert!(!body.contains_key("thinkingConfig"));
    }

    #[test]
    fn openai_writes_reasoning_effort_and_clamps_max_to_high() {
        let mut body = body_with_max_tokens(None);
        params(ReasoningDialect::Openai, ReasoningEffort::Medium).apply_to_body(&mut body);
        assert_eq!(body["reasoning_effort"], "medium");

        let mut body = body_with_max_tokens(None);
        params(ReasoningDialect::Openai, ReasoningEffort::Max).apply_to_body(&mut body);
        assert_eq!(body["reasoning_effort"], "high");
    }

    #[test]
    fn deepseek_writes_thinking_type() {
        let mut body = body_with_max_tokens(None);
        params(ReasoningDialect::Deepseek, ReasoningEffort::Low).apply_to_body(&mut body);
        assert_eq!(body["thinking"], json!({ "type": "enabled" }));
    }

    #[test]
    fn anthropic_writes_budget_and_keeps_it_below_max_tokens() {
        let mut body = body_with_max_tokens(None);
        params(ReasoningDialect::Anthropic, ReasoningEffort::Medium).apply_to_body(&mut body);
        assert_eq!(
            body["thinking"],
            json!({ "type": "enabled", "budget_tokens": 8192 })
        );

        let mut body = body_with_max_tokens(Some(4096));
        params(ReasoningDialect::Anthropic, ReasoningEffort::High).apply_to_body(&mut body);
        assert_eq!(body["thinking"]["budget_tokens"], 4095);
    }

    #[test]
    fn gemini_writes_camel_case_thinking_budget() {
        let mut body = body_with_max_tokens(None);
        params(ReasoningDialect::Gemini, ReasoningEffort::Max).apply_to_body(&mut body);
        assert_eq!(body["thinkingConfig"], json!({ "thinkingBudget": 32768 }));
    }

    #[test]
    fn explicit_budget_overrides_effort_mapping() {
        let mut body = body_with_max_tokens(None);
        let params = ReasoningParams {
            dialect: ReasoningDialect::Gemini,
            effort: ReasoningEffort::Low,
            budget_tokens: Some(6000),
            custom_param_name: None,
        };
        params.apply_to_body(&mut body);
        assert_eq!(body["thinkingConfig"]["thinkingBudget"], 6000);
    }

    fn model_setting(
        supports_reasoning: bool,
        dialect: &str,
        effort: Option<&str>,
    ) -> ModelSetting {
        ModelSetting {
            supports_reasoning,
            reasoning_dialect: dialect.to_string(),
            reasoning_effort: effort.map(str::to_string),
            ..ModelSetting::default()
        }
    }

    fn resolved_effort(params: Option<ReasoningParams>) -> Option<&'static str> {
        params.map(|params| params.effort.id())
    }

    #[test]
    fn missing_model_setting_sends_nothing() {
        let params = resolve_reasoning_params(None, None, "m").expect("应解析成功");
        assert!(params.is_none());

        // 请求覆盖也不能让未配置的模型凭空产生方言。
        let params = resolve_reasoning_params(None, Some("high"), "m").expect("应解析成功");
        assert!(params.is_none());
    }

    #[test]
    fn model_default_is_used_and_request_override_wins() {
        let setting = model_setting(true, "openai", Some("low"));
        let params = resolve_reasoning_params(Some(&setting), None, "m").expect("模型默认应生效");
        assert_eq!(resolved_effort(params), Some("low"));

        let params =
            resolve_reasoning_params(Some(&setting), Some("max"), "m").expect("请求覆盖应生效");
        assert_eq!(resolved_effort(params), Some("max"));
    }

    #[test]
    fn model_dialect_comes_from_model_setting() {
        let setting = model_setting(true, "anthropic", Some("medium"));
        let params = resolve_reasoning_params(Some(&setting), None, "m").expect("应解析成功");
        let params = params.expect("应产生推理参数");
        assert_eq!(params.dialect, ReasoningDialect::Anthropic);

        // 方言为 none 的模型即便有默认强度也不产生参数。
        let setting = model_setting(true, "none", Some("high"));
        assert!(
            resolve_reasoning_params(Some(&setting), None, "m")
                .expect("应解析成功")
                .is_none()
        );
    }

    #[test]
    fn unsupported_model_only_accepts_explicit_off() {
        let setting = model_setting(false, "openai", Some("high"));
        assert!(
            resolve_reasoning_params(Some(&setting), None, "m")
                .expect("缺省应不发送")
                .is_none()
        );
        assert!(
            resolve_reasoning_params(Some(&setting), Some("off"), "m")
                .expect("显式关闭应允许")
                .is_none()
        );
        assert!(matches!(
            resolve_reasoning_params(Some(&setting), Some("high"), "m"),
            Err(AppError::InvalidInput(_))
        ));
    }

    #[test]
    fn invalid_override_effort_is_rejected() {
        let setting = model_setting(true, "openai", Some("medium"));
        assert!(matches!(
            resolve_reasoning_params(Some(&setting), Some("bogus"), "m"),
            Err(AppError::InvalidInput(_))
        ));
    }

    #[test]
    fn none_dialect_never_sends_even_with_override() {
        let setting = model_setting(true, "none", Some("high"));
        let params = resolve_reasoning_params(Some(&setting), Some("max"), "m")
            .expect("方言为 none 时应静默跳过");
        assert!(params.is_none());
    }

    #[test]
    fn custom_param_name_overrides_builtin_dialect_mapping() {
        let mut body = Map::new();
        let params = ReasoningParams {
            dialect: ReasoningDialect::Openai,
            effort: ReasoningEffort::Medium,
            budget_tokens: None,
            custom_param_name: Some("thinking_level".into()),
        };
        params.apply_to_body(&mut body);
        // 自定义字段名生效，内置的 reasoning_effort 不再写入。
        assert_eq!(body["thinking_level"], "medium");
        assert!(body.get("reasoning_effort").is_none());
    }

    #[test]
    fn custom_param_name_skips_write_when_effort_is_off() {
        let mut body = Map::new();
        let params = ReasoningParams {
            dialect: ReasoningDialect::Openai,
            effort: ReasoningEffort::Off,
            budget_tokens: None,
            custom_param_name: Some("thinking_level".into()),
        };
        params.apply_to_body(&mut body);
        assert!(body.is_empty(), "关闭思考时不应写任何字段");
    }

    #[test]
    fn blank_custom_param_name_falls_back_to_dialect() {
        let mut body = Map::new();
        let params = ReasoningParams {
            dialect: ReasoningDialect::Openai,
            effort: ReasoningEffort::High,
            budget_tokens: None,
            custom_param_name: Some("   ".into()),
        };
        params.apply_to_body(&mut body);
        assert_eq!(body["reasoning_effort"], "high", "空白自定义名应走内置映射");
    }
}
