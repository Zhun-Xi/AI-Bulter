//! 各厂商「思考强度」参数的方言适配。
//!
//! 传输层只有 OpenAI 兼容的 `chat/completions`，但不同服务商表达推理强度的字段不同：
//! 因此把「方言 + 档位」抽象成配置，写请求体时只输出该方言认识的字段。
//!
//! 档位是**自由字符串**：来源是用户在模型设置里勾选的档位（`ModelSetting.reasoning_levels`，
//! 含自定义档位），发送时原样透传、不做白名单收敛——档位列表本身就是用户对模型能力的声明。

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::error::{AppError, AppResult};
use crate::store::models::ModelSetting;

/// Anthropic 要求 `budget_tokens` 至少 1024。
const MIN_THINKING_BUDGET: i64 = 1024;
/// 最高档的思考预算；映射不到的档位与自定义档位都收敛到这里。
const MAX_THINKING_BUDGET: i64 = 32768;

/// 保存配置时允许的方言取值。
pub const ALL_DIALECT_IDS: &[&str] = &["none", "openai", "deepseek", "anthropic", "gemini"];
/// 旧 UI 的内置档位集合；模型没有勾选任何档位时仍放行，兼容存量数据。
pub const BUILTIN_REASONING_LEVELS: &[&str] = &["minimal", "low", "medium", "high", "xhigh", "max"];
/// 表示「不发送」的档位写法。
const OFF_LEVEL_IDS: &[&str] = &["", "off", "none"];

fn is_off_level(level: &str) -> bool {
    OFF_LEVEL_IDS.contains(&level)
}

/// 勾选档位里的「最高档」，语义与前端 `findHighestLevel` 一致：
/// 内置档位按从低到高取最后者；存在自定义档位时取数组里最后一个。
///
/// 用途：`deepseek` 是开关型方言，只勾档位、没设默认档位时，
/// 前端界面会显示最高勾选档；请求体必须发送同一个档位，否则 UI 与实际请求不一致。
fn highest_checked_level(levels: &[String]) -> Option<String> {
    let real: Vec<&str> = levels
        .iter()
        .map(|level| level.trim())
        .filter(|level| !level.is_empty() && !is_off_level(&level.to_ascii_lowercase()))
        .collect();
    let custom = real
        .iter()
        .rev()
        .find(|level| !BUILTIN_REASONING_LEVELS.contains(&level.to_ascii_lowercase().as_str()));
    if let Some(level) = custom {
        return Some(level.to_ascii_lowercase());
    }
    real.iter()
        .map(|level| level.to_ascii_lowercase())
        .max_by_key(|level| {
            BUILTIN_REASONING_LEVELS
                .iter()
                .position(|candidate| candidate == level)
                .unwrap_or(0)
        })
}

/// 档位对应的思考预算（供 anthropic / gemini 按预算表达强度）。
///
/// 只覆盖内置档位；勾选里的自定义档位一律按最高档处理。
fn level_budget_tokens(level: &str) -> Option<i64> {
    match level {
        "minimal" => Some(1024),
        "low" => Some(2048),
        "medium" => Some(8192),
        "high" => Some(16384),
        "xhigh" | "max" => Some(MAX_THINKING_BUDGET),
        _ => Some(MAX_THINKING_BUDGET),
    }
}

/// 归一化外部传入的档位：trim + 小写 + 过滤空白。
fn normalize_level_input(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_ascii_lowercase)
}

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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReasoningParams {
    pub dialect: ReasoningDialect,
    /// 要发送的档位（小写原样，如 `xhigh` 或自定义档位）；「不发送」的档位在构造时已被滤掉。
    pub effort: String,
    /// 显式预算优先于按档位换算（当前界面不暴露，保留给后续精确控制）。
    pub budget_tokens: Option<i64>,
    /// 用户自定义的请求体字段名；`Some` 时跳过内置方言映射，直接写该字段。
    pub custom_param_name: Option<String>,
}

impl ReasoningParams {
    /// 当前档位 id；供其他协议（如 Responses）自行映射。
    pub fn effort_id(&self) -> &str {
        &self.effort
    }

    /// 由配置值构造；方言为 `none` 或档位表示「不发送」时返回 `None`。
    ///
    /// 例外：`deepseek` 方言是**开关型**——只发 `thinking.type = enabled`，
    /// 档位不影响该字段的取值，因此即便没有勾选任何档位也应发送开关。
    pub fn from_config(dialect: &str, effort: &str) -> Option<Self> {
        let dialect = ReasoningDialect::from_id(dialect);
        let effort = normalize_level_input(Some(effort)).unwrap_or_default();
        if dialect == ReasoningDialect::None {
            return None;
        }
        if dialect != ReasoningDialect::Deepseek && is_off_level(&effort) {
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
    /// 若配置了 `custom_param_name`，跳过内置方言映射，直接把当前档位写到该字段名下。
    pub fn apply_to_body(&self, body: &mut Map<String, Value>) {
        // 开关型方言（deepseek）不看档位；其余方言没有档位就没有可写的值。
        let is_switch_dialect = self.dialect == ReasoningDialect::Deepseek;
        if !is_switch_dialect && is_off_level(&self.effort) {
            return;
        }
        if let Some(name) = self
            .custom_param_name
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
        {
            if is_off_level(&self.effort) {
                return;
            }
            body.insert(name.to_string(), json!(self.effort));
            return;
        }
        match self.dialect {
            ReasoningDialect::None => {}
            ReasoningDialect::Openai => {
                // 档位原样透传：档位列表是用户在模型设置里勾选的能力声明，这里不代做收敛。
                body.insert("reasoning_effort".into(), json!(self.effort));
            }
            ReasoningDialect::Deepseek => {
                // DeepSeek 现行 API：`thinking` 是开关，`reasoning_effort` 是强度，
                // 两者独立——开关恒发，勾了档位才附加强度（规格见 deepseek-harness 实测）。
                body.insert("thinking".into(), json!({ "type": "enabled" }));
                if !is_off_level(&self.effort) {
                    body.insert("reasoning_effort".into(), json!(self.effort));
                }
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
            .or_else(|| level_budget_tokens(&self.effort))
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
/// 方言与默认档位都取自模型级 `ModelSetting`，不读取厂商层设置：
/// 模型没有设置条目时既没有方言也没有默认档位，视作「不发送推理参数」。
/// 档位校验以模型勾选的 `reasoning_levels` 为准；模型一个档位都没勾时放行旧内置集合，
/// 兼容旧版本保存的存量数据。`supports_reasoning = false` 的模型只接受显式关闭。
pub fn resolve_reasoning_params(
    setting: Option<&ModelSetting>,
    override_effort: Option<&str>,
    model_label: &str,
) -> AppResult<Option<ReasoningParams>> {
    let override_effort = normalize_level_input(override_effort);
    let supports_reasoning = setting.is_none_or(|setting| setting.supports_reasoning);
    if !supports_reasoning {
        if override_effort
            .as_deref()
            .is_some_and(|level| !is_off_level(level))
        {
            return Err(AppError::InvalidInput(format!(
                "模型 {model_label} 不支持思考强度设置"
            )));
        }
        return Ok(None);
    }
    let checked_levels: Vec<String> = setting
        .map(|setting| {
            setting
                .reasoning_levels
                .iter()
                .map(|level| level.trim().to_ascii_lowercase())
                .collect()
        })
        .unwrap_or_default();
    let is_allowed = |level: &str| -> bool {
        is_off_level(level)
            || checked_levels.iter().any(|candidate| candidate == level)
            // 一个档位都没勾的模型沿用旧内置档位，避免存量数据保存/发送直接报错。
            || (checked_levels.is_empty() && BUILTIN_REASONING_LEVELS.contains(&level))
    };
    if let Some(level) = override_effort.as_deref()
        && !is_allowed(level)
    {
        return Err(AppError::InvalidInput(format!(
            "思考强度 {level} 未在该模型的档位中勾选，请先到模型设置里勾选"
        )));
    }
    let dialect = setting
        .map(|setting| setting.reasoning_dialect.as_str())
        .unwrap_or("none");
    let model_effort = normalize_level_input(
        setting
            .and_then(|setting| setting.reasoning_effort.as_deref()),
    );
    if let Some(level) = model_effort.as_deref()
        && !is_allowed(level)
    {
        return Err(AppError::InvalidInput(format!(
            "默认思考强度 {level} 未在该模型的档位中勾选，请先到模型设置里勾选"
        )));
    }
    // 显式选了「不发送」档位（none/off）在任何方言下都关闭思考——deepseek 的开关也不发。
    let is_explicit_off = override_effort
        .as_deref()
        .is_some_and(is_off_level)
        || (override_effort.is_none() && model_effort.as_deref().is_some_and(is_off_level));
    let mut effort = override_effort.or(model_effort).unwrap_or_default();
    if is_explicit_off {
        return Ok(None);
    }
    // deepseek 是开关型方言：只勾了档位、没设默认档位时，界面会显示最高勾选档，
    // 这里发送同一个档位，避免「界面显示高、请求没带强度」。
    if effort.is_empty() && dialect == "deepseek" {
        if let Some(highest) = highest_checked_level(&checked_levels) {
            effort = highest;
        }
    }
    // 档位为空（一个都没勾、也没落默认档位）时：开关型方言（deepseek）仍发开关，
    // 其余方言没有可写的值，视作不发送。
    if effort.is_empty() && dialect != "deepseek" {
        return Ok(None);
    }
    let mut params = ReasoningParams::from_config(dialect, &effort);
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

    fn params(dialect: ReasoningDialect, effort: &str) -> ReasoningParams {
        ReasoningParams {
            dialect,
            effort: effort.to_string(),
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
        assert!(ReasoningParams::from_config("openai", "none").is_none());
        assert!(ReasoningParams::from_config("bogus", "high").is_none());

        let mut body = body_with_max_tokens(None);
        params(ReasoningDialect::None, "high").apply_to_body(&mut body);
        assert!(!body.contains_key("reasoning_effort"));
        assert!(!body.contains_key("thinking"));
        assert!(!body.contains_key("thinkingConfig"));
    }

    #[test]
    fn deepseek_without_default_sends_highest_checked_level() {
        // 与前端 findHighestLevel 对齐：界面显示「高」，请求体也必须是 high。
        let mut body = Map::new();
        let setting = ModelSetting {
            supports_reasoning: true,
            reasoning_dialect: "deepseek".into(),
            reasoning_effort: None,
            reasoning_levels: vec!["low".into(), "medium".into(), "high".into()],
            ..Default::default()
        };
        let params = resolve_reasoning_params(Some(&setting), None, "m")
            .expect("应成功")
            .expect("deepseek 应产生参数");
        params.apply_to_body(&mut body);
        assert_eq!(body["thinking"]["type"], "enabled");
        assert_eq!(body["reasoning_effort"], "high");
    }

    #[test]
    fn openai_writes_reasoning_effort_as_is() {
        let mut body = body_with_max_tokens(None);
        params(ReasoningDialect::Openai, "medium").apply_to_body(&mut body);
        assert_eq!(body["reasoning_effort"], "medium");

        // xhigh 不收敛：档位列表是用户勾选的能力声明。
        let mut body = body_with_max_tokens(None);
        params(ReasoningDialect::Openai, "xhigh").apply_to_body(&mut body);
        assert_eq!(body["reasoning_effort"], "xhigh");
    }

    #[test]
    fn deepseek_writes_thinking_switch_and_effort() {
        // DeepSeek 现行 API：thinking 开关 + reasoning_effort 强度同时发送。
        let mut body = body_with_max_tokens(None);
        params(ReasoningDialect::Deepseek, "low").apply_to_body(&mut body);
        assert_eq!(body["thinking"], json!({ "type": "enabled" }));
        assert_eq!(body["reasoning_effort"], "low");
    }

    #[test]
    fn deepseek_switch_sends_even_without_level() {
        // 没勾任何档位：只发 thinking 开关，不带 reasoning_effort。
        let params = ReasoningParams::from_config("deepseek", "")
            .expect("deepseek 方言无档位也应构造参数");
        assert_eq!(params.effort, "");
        let mut body = body_with_max_tokens(None);
        params.apply_to_body(&mut body);
        assert_eq!(body["thinking"], json!({ "type": "enabled" }));
        assert!(body.get("reasoning_effort").is_none());

        // 对照：openai 方言无档位时不发送。
        assert!(ReasoningParams::from_config("openai", "").is_none());
    }

    #[test]
    fn anthropic_writes_budget_and_keeps_it_below_max_tokens() {
        let mut body = body_with_max_tokens(None);
        params(ReasoningDialect::Anthropic, "medium").apply_to_body(&mut body);
        assert_eq!(
            body["thinking"],
            json!({ "type": "enabled", "budget_tokens": 8192 })
        );

        let mut body = body_with_max_tokens(Some(4096));
        params(ReasoningDialect::Anthropic, "high").apply_to_body(&mut body);
        assert_eq!(body["thinking"]["budget_tokens"], 4095);
    }

    #[test]
    fn unknown_levels_take_the_highest_budget() {
        let mut body = body_with_max_tokens(None);
        params(ReasoningDialect::Anthropic, "xhigh").apply_to_body(&mut body);
        assert_eq!(
            body["thinking"],
            json!({ "type": "enabled", "budget_tokens": MAX_THINKING_BUDGET })
        );

        let mut body = body_with_max_tokens(None);
        params(ReasoningDialect::Gemini, "turbo").apply_to_body(&mut body);
        assert_eq!(
            body["thinkingConfig"],
            json!({ "thinkingBudget": MAX_THINKING_BUDGET })
        );
    }

    #[test]
    fn gemini_writes_camel_case_thinking_budget() {
        let mut body = body_with_max_tokens(None);
        params(ReasoningDialect::Gemini, "max").apply_to_body(&mut body);
        assert_eq!(body["thinkingConfig"], json!({ "thinkingBudget": 32768 }));
    }

    #[test]
    fn explicit_budget_overrides_effort_mapping() {
        let mut body = body_with_max_tokens(None);
        let params = ReasoningParams {
            dialect: ReasoningDialect::Gemini,
            effort: "low".into(),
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

    fn setting_with_levels(
        dialect: &str,
        effort: Option<&str>,
        levels: &[&str],
    ) -> ModelSetting {
        ModelSetting {
            reasoning_levels: levels.iter().map(|level| level.to_string()).collect(),
            ..model_setting(true, dialect, effort)
        }
    }

    fn resolved_effort(params: Option<ReasoningParams>) -> Option<String> {
        params.map(|params| params.effort)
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
        // levels 为空：放行旧内置档位（存量数据兼容）。
        let setting = model_setting(true, "openai", Some("low"));
        let params = resolve_reasoning_params(Some(&setting), None, "m").expect("模型默认应生效");
        assert_eq!(resolved_effort(params), Some("low".to_string()));

        let params =
            resolve_reasoning_params(Some(&setting), Some("max"), "m").expect("请求覆盖应生效");
        assert_eq!(resolved_effort(params), Some("max".to_string()));
    }

    #[test]
    fn levels_validate_override_and_default() {
        let setting = setting_with_levels("openai", Some("xhigh"), &["low", "xhigh", "turbo"]);
        let params = resolve_reasoning_params(Some(&setting), None, "m").expect("默认档位应生效");
        assert_eq!(resolved_effort(params), Some("xhigh".to_string()));

        // 勾选里的自定义档位原样透传。
        let params = resolve_reasoning_params(Some(&setting), Some("Turbo"), "m")
            .expect("自定义档位应生效");
        assert_eq!(resolved_effort(params), Some("turbo".to_string()));

        // 未勾选的档位被拒绝。
        assert!(matches!(
            resolve_reasoning_params(Some(&setting), Some("high"), "m"),
            Err(AppError::InvalidInput(_))
        ));
        let unset_default = setting_with_levels("openai", None, &["low"]);
        assert!(matches!(
            resolve_reasoning_params(Some(&unset_default), Some("xhigh"), "m"),
            Err(AppError::InvalidInput(_))
        ));
    }

    #[test]
    fn model_dialect_comes_from_model_setting() {
        let setting = model_setting(true, "anthropic", Some("medium"));
        let params = resolve_reasoning_params(Some(&setting), None, "m").expect("应解析成功");
        let params = params.expect("应产生推理参数");
        assert_eq!(params.dialect, ReasoningDialect::Anthropic);

        // 方言为 none 的模型即便有默认档位也不产生参数。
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
    fn none_dialect_never_sends_even_with_override() {
        let setting = model_setting(true, "none", Some("high"));
        let params = resolve_reasoning_params(Some(&setting), Some("max"), "m")
            .expect("方言为 none 时应静默跳过");
        assert!(params.is_none());
    }

    #[test]
    fn deepseek_switch_respects_explicit_none() {
        // 会话里显式选「不发送」档位：开关型方言的 thinking 开关也不发。
        let setting = setting_with_levels("deepseek", None, &["low", "max"]);
        assert!(
            resolve_reasoning_params(Some(&setting), Some("none"), "m")
                .expect("显式不发送应解析成功")
                .is_none()
        );

        // 对照：没选档位（跟随默认，默认为空）时，按最高勾选档发送。
        // 与前端 findHighestLevel 一致：界面显示「最高 / max」，请求体也必须是 max。
        let params = resolve_reasoning_params(Some(&setting), None, "m")
            .expect("未选档位应解析成功")
            .expect("deepseek 开关应发送");
        assert_eq!(params.dialect, ReasoningDialect::Deepseek);
        assert_eq!(params.effort, "max");
        let mut body = Map::new();
        params.apply_to_body(&mut body);
        assert_eq!(body["thinking"], json!({ "type": "enabled" }));
        assert_eq!(body["reasoning_effort"], "max");
    }

    #[test]
    fn custom_param_name_overrides_builtin_dialect_mapping() {
        let mut body = Map::new();
        let params = ReasoningParams {
            dialect: ReasoningDialect::Openai,
            effort: "medium".into(),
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
            effort: "off".into(),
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
            effort: "high".into(),
            budget_tokens: None,
            custom_param_name: Some("   ".into()),
        };
        params.apply_to_body(&mut body);
        assert_eq!(body["reasoning_effort"], "high", "空白自定义名应走内置映射");
    }
}
