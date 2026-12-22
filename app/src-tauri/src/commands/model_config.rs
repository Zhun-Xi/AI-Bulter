//! 模型配置与连通性测试命令。

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::State;

use crate::AppState;
use crate::error::{AppError, AppResult};
use crate::llm::provider::{ChatMessage, ChatRequest};
use crate::llm::model_metadata::{self, GatewayMetadata, ResolvedModelMetadata};
use crate::llm::reasoning::{ALL_DIALECT_IDS, BUILTIN_REASONING_LEVELS};
use crate::llm::secret_store::secret_ref_for_config;
use crate::session::now_millis;
use crate::store::model_config_store::{self, ModelConfigRow};
use crate::store::model_metadata_store;
use crate::store::models::{
    ChatRole, ModelConfigHeader, ModelConfigInput, ModelConfigView, ModelSetting, TestModelResult,
};

/// 模型输入类型白名单，顺序即展示顺序。
pub const ALL_INPUT_TYPES: [&str; 5] = ["text", "image", "video", "audio", "pdf"];

/// 归一化并校验自定义请求头：空白行自动过滤；启用项必须为合法 HTTP 头名/值。
fn normalize_custom_headers(headers: Vec<ModelConfigHeader>) -> AppResult<Vec<ModelConfigHeader>> {
    let mut normalized = Vec::new();
    for entry in headers {
        let key = entry.key.trim().to_string();
        let value = entry.value.trim().to_string();
        if key.is_empty() && value.is_empty() {
            continue;
        }
        if entry.enabled {
            if key.is_empty() {
                return Err(AppError::InvalidInput("已启用的请求头键名不能为空".into()));
            }
            reqwest::header::HeaderName::from_bytes(key.as_bytes()).map_err(|_| {
                AppError::InvalidInput(format!("请求头键名不合法：{key}"))
            })?;
            reqwest::header::HeaderValue::from_str(&value).map_err(|_| {
                AppError::InvalidInput(format!("请求头「{key}」的值包含非法字符"))
            })?;
        }
        normalized.push(ModelConfigHeader {
            enabled: entry.enabled,
            key,
            value,
        });
    }
    Ok(normalized)
}

fn resolve_request_headers(
    state: &AppState,
    provided: Option<Vec<ModelConfigHeader>>,
    config_id: Option<&str>,
) -> AppResult<Vec<ModelConfigHeader>> {
    if let Some(headers) = provided {
        return normalize_custom_headers(headers);
    }
    if let Some(config_id) = config_id.map(str::trim).filter(|value| !value.is_empty())
        && let Some(row) = state
            .db
            .with_conn(|conn| model_config_store::find_model_config_row(conn, config_id))?
    {
        return Ok(row.custom_headers);
    }
    Ok(Vec::new())
}

/// 模型能力白名单。
pub const ALL_MODEL_CAPABILITIES: [&str; 3] =
    ["structuredOutput", "nativeSearch", "systemMessage"];

#[tauri::command]
pub fn list_model_configs(state: State<'_, AppState>) -> AppResult<Vec<ModelConfigView>> {
    state.db.with_conn(|conn| {
        Ok(model_config_store::list_model_config_rows(conn)?
            .iter()
            .map(ModelConfigRow::to_view)
            .collect())
    })
}

/// 校验 `base_url`：仅允许 http/https，且必须包含主机名。
///
/// 允许本机与内网地址（本地模型常用），因此不限制 host 的具体取值；
/// 其他 scheme（file、ftp、javascript 等）一律拒绝。前端保留同名校验做即时反馈，
/// 这里是最终裁决，mock 与桌面端共用同一套规则文案。
fn validate_base_url(base_url: &str) -> AppResult<()> {
    let Some((scheme, rest)) = base_url.split_once(':') else {
        return Err(AppError::InvalidInput("base_url 不是合法的 URL".into()));
    };
    if scheme.is_empty() {
        return Err(AppError::InvalidInput(
            "base_url 缺少协议，需以 http:// 或 https:// 开头".into(),
        ));
    }
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err(AppError::InvalidInput(format!(
            "base_url 仅支持 http 或 https，当前为 {scheme}"
        )));
    }
    // WHATWG 解析器会把 `http:/path`、`http:///path` 的首个路径段当成主机名，
    // 与用户输入的字面含义不符；先按原始字符串要求 `scheme://` 加非空主机名。
    let Some(authority) = rest.strip_prefix("//") else {
        return Err(AppError::InvalidInput("base_url 缺少主机名".into()));
    };
    let host_end = authority.find(['/', '?', '#']).unwrap_or(authority.len());
    if authority[..host_end].is_empty() {
        return Err(AppError::InvalidInput("base_url 缺少主机名".into()));
    }
    let parsed = reqwest::Url::parse(base_url)
        .map_err(|_| AppError::InvalidInput("base_url 不是合法的 URL".into()))?;
    if parsed.host_str().is_none_or(str::is_empty) {
        return Err(AppError::InvalidInput("base_url 缺少主机名".into()));
    }
    Ok(())
}

/// 校验枚举型配置：未传时沿用旧值或默认值，传入非法值直接报错。
fn normalize_choice(
    value: Option<&str>,
    fallback: &str,
    allowed: &[&str],
    label: &str,
) -> AppResult<String> {
    let value = value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(fallback)
        .to_ascii_lowercase();
    if allowed.contains(&value.as_str()) {
        Ok(value)
    } else {
        Err(AppError::InvalidInput(format!(
            "{label}取值 {value} 不受支持，可选 {allowed:?}"
        )))
    }
}

/// 归一化模型列表：去空、保序去重。允许为空——新建厂商可以还没有任何模型。
fn normalize_models(values: &[String]) -> AppResult<Vec<String>> {
    let mut models: Vec<String> = Vec::new();
    for value in values {
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        if !models.iter().any(|existing| existing == value) {
            models.push(value.to_string());
        }
    }
    Ok(models)
}

/// `models` 是权威列表；只有未传 `models` 时才回退到旧的 `model` 字段。
/// 两者都为空时返回空列表——空模型列表是合法状态（发送前由链路校验兜底）。
fn resolve_models(models: Option<&[String]>, fallback_model: &str) -> AppResult<Vec<String>> {
    match models {
        Some(entries) => normalize_models(entries),
        None => {
            let model = fallback_model.trim();
            if model.is_empty() {
                return Ok(Vec::new());
            }
            Ok(vec![model.to_string()])
        }
    }
}

/// 归一化白名单列表：保序、去重、丢弃非白名单项。
fn normalize_string_list(values: &[String], allowed: &[&str]) -> Vec<String> {
    let mut result: Vec<String> = Vec::new();
    for value in values {
        let trimmed = value.trim();
        if trimmed.is_empty() || !allowed.contains(&trimmed) {
            continue;
        }
        if !result.iter().any(|existing| existing == trimmed) {
            result.push(trimmed.to_string());
        }
    }
    result
}

/// 归一化自由取值列表：保序、去重、去空，不限制取值。
fn normalize_free_string_list(values: &[String]) -> Vec<String> {
    let mut result: Vec<String> = Vec::new();
    for value in values {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !result.iter().any(|existing| existing == trimmed) {
            result.push(trimmed.to_string());
        }
    }
    result
}

/// 归一化模型的默认思考档位。
///
/// 档位是用户在模型设置里勾选的自由字符串，默认档位必须是其中之一；
/// 「不发送」类写法（off/none）直接放行。模型一个档位都没勾时放行旧内置集合，
/// 兼容旧版本保存的存量数据。
fn normalize_reasoning_effort_value(
    value: Option<&str>,
    levels: &[String],
    model: &str,
) -> AppResult<Option<String>> {
    let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let effort = value.to_ascii_lowercase();
    let is_allowed = effort == "off"
        || effort == "none"
        || levels.iter().any(|level| level.eq_ignore_ascii_case(&effort))
        || (levels.is_empty() && BUILTIN_REASONING_LEVELS.contains(&effort.as_str()));
    if !is_allowed {
        return Err(AppError::InvalidInput(format!(
            "模型 {model} 的默认思考强度 {effort} 未在其推理档位中勾选"
        )));
    }
    Ok(Some(effort))
}

/// 校验可选的采样温度：必须是 0–2 之间的有限数，否则报错。
fn normalize_optional_temperature(value: Option<f64>) -> AppResult<Option<f64>> {
    match value {
        Some(temperature) if !temperature.is_finite() || !(0.0..=2.0).contains(&temperature) => {
            Err(AppError::InvalidInput(
                "模型的 temperature 需在 0 到 2 之间".into(),
            ))
        }
        other => Ok(other),
    }
}

/// 校验可选的窗口/上限类数值：必须是正整数，否则报错。
fn normalize_optional_positive(
    value: Option<i64>,
    label: &str,
) -> AppResult<Option<i64>> {
    match value {
        Some(number) if number <= 0 => Err(AppError::InvalidInput(format!(
            "{label} 必须为正整数"
        ))),
        other => Ok(other),
    }
}

/// 归一化模型级设置：剪掉已不在 `models` 中的条目，校验方言与强度，
/// 不支持思考的模型清空强度；档位列表只做去空去重，不限制取值。
fn normalize_model_settings(
    input: Option<BTreeMap<String, ModelSetting>>,
    existing: Option<&BTreeMap<String, ModelSetting>>,
    models: &[String],
) -> AppResult<BTreeMap<String, ModelSetting>> {
    let source = input.or_else(|| existing.cloned()).unwrap_or_default();
    let mut normalized = BTreeMap::new();
    for (model, setting) in source {
        if !models.iter().any(|candidate| candidate == &model) {
            continue;
        }
        let reasoning_dialect = normalize_choice(
            Some(setting.reasoning_dialect.as_str()),
            "none",
            ALL_DIALECT_IDS,
            &format!("模型 {model} 的推理参数格式"),
        )?;
        let reasoning_levels = normalize_free_string_list(&setting.reasoning_levels);
        let reasoning_effort = normalize_reasoning_effort_value(
            setting.reasoning_effort.as_deref(),
            &reasoning_levels,
            &model,
        )?;
        let supports_reasoning = setting.supports_reasoning;
        normalized.insert(
            model,
            ModelSetting {
                supports_reasoning,
                reasoning_dialect,
                reasoning_effort: if supports_reasoning {
                    reasoning_effort
                } else {
                    None
                },
                enabled: setting.enabled,
                context_window: normalize_optional_positive(
                    setting.context_window,
                    "模型的上下文窗口",
                )?,
                max_output_tokens: normalize_optional_positive(
                    setting.max_output_tokens,
                    "模型的最大输出 token",
                )?,
                input_types: normalize_string_list(&setting.input_types, &ALL_INPUT_TYPES),
                capabilities: normalize_string_list(
                    &setting.capabilities,
                    &ALL_MODEL_CAPABILITIES,
                ),
                reasoning_levels,
                reasoning_mapping: setting.reasoning_mapping,
                temperature: normalize_optional_temperature(setting.temperature)?,
                max_tokens: normalize_optional_positive(
                    setting.max_tokens,
                    "模型的最大输出 token",
                )?,
                reasoning_param_name: setting
                    .reasoning_param_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string),
            },
        );
    }
    Ok(normalized)
}

#[tauri::command]
pub fn save_model_config(
    state: State<'_, AppState>,
    input: ModelConfigInput,
) -> AppResult<ModelConfigView> {
    let name = input.name.trim().to_string();
    let base_url = input.base_url.trim().to_string();
    if name.is_empty() {
        return Err(AppError::InvalidInput("名称不能为空".into()));
    }
    // `models` 是权威列表，`model` 仅作旧调用方的回退；主模型恒取 `models[0]`。
    let models = resolve_models(input.models.as_deref(), &input.model)?;
    // 自定义厂商允许 Base URL 留空（占位态，发送前校验兜底）；填了就校验格式。
    if !base_url.is_empty() {
        validate_base_url(&base_url)?;
    }
    let temperature = input.temperature.unwrap_or(0.7);
    if !(0.0..=2.0).contains(&temperature) {
        return Err(AppError::InvalidInput(
            "temperature 需在 0 到 2 之间".into(),
        ));
    }
    if matches!(input.max_tokens, Some(value) if value <= 0) {
        return Err(AppError::InvalidInput("max_tokens 必须为正整数".into()));
    }
    if matches!(input.context_window, Some(value) if value <= 0) {
        return Err(AppError::InvalidInput("context_window 必须为正整数".into()));
    }

    let requested_id = input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let existing = match &requested_id {
        Some(config_id) => {
            let row = state
                .db
                .with_conn(|conn| model_config_store::find_model_config_row(conn, config_id))?;
            if row.is_none() {
                return Err(AppError::NotFound(format!("模型配置 {config_id} 不存在")));
            }
            row
        }
        None => None,
    };

    let config_id = existing
        .as_ref()
        .map(|row| row.id.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

    let model_settings = normalize_model_settings(
        input.model_settings,
        existing.as_ref().map(|row| &row.model_settings),
        &models,
    )?;

    let api_format = normalize_choice(
        input.api_format.as_deref(),
        existing
            .as_ref()
            .map(|row| row.api_format.as_str())
            .unwrap_or("chat"),
        &crate::llm::ALL_API_FORMATS,
        "API 格式",
    )?;
    let extra_params = match &input.extra_params {
        Some(entries) => crate::llm::extra_params::validate_extra_params(entries)?,
        None => existing
            .as_ref()
            .map(|row| row.extra_params.clone())
            .unwrap_or_default(),
    };
    let custom_headers = match input.custom_headers {
        Some(entries) => normalize_custom_headers(entries)?,
        None => existing
            .as_ref()
            .map(|row| row.custom_headers.clone())
            .unwrap_or_default(),
    };
    let preset_id = match input.preset_id {
        Some(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        None => existing.as_ref().and_then(|row| row.preset_id.clone()),
    };

    let api_key = input
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    // 先记住旧 Key，钥匙串写入后若数据库失败可以原样回滚。
    let previous_key = if api_key.is_some() {
        state.secrets.get_api_key(&config_id)?
    } else {
        None
    };
    if let Some(api_key) = api_key {
        state.secrets.set_api_key(&config_id, api_key)?;
    }
    let has_existing_secret = existing
        .as_ref()
        .and_then(|row| row.secret_ref.as_ref())
        .is_some();
    let secret_ref = if api_key.is_some() || has_existing_secret {
        Some(secret_ref_for_config(&config_id))
    } else {
        None
    };

    let now = now_millis();
    let row = ModelConfigRow {
        id: config_id.clone(),
        name,
        base_url,
        // 空模型列表是合法状态；主模型列随之留空。
        model: models.first().cloned().unwrap_or_default(),
        models,
        secret_ref,
        temperature,
        max_tokens: input.max_tokens,
        is_default: existing.as_ref().map(|row| row.is_default).unwrap_or(false),
        context_window: input
            .context_window
            .unwrap_or_else(|| {
                existing
                    .as_ref()
                    .map(|row| row.context_window)
                    .unwrap_or(model_config_store::DEFAULT_CONTEXT_WINDOW)
            }),
        api_format,
        model_settings,
        preset_id,
        custom_headers,
        extra_params,
        created_at: existing.as_ref().map(|row| row.created_at).unwrap_or(now),
        updated_at: now,
    };
    let make_default = match input.is_default {
        Some(true) => true,
        Some(false) => false,
        None => {
            existing.is_none()
                && !state
                    .db
                    .with_conn(|conn| model_config_store::has_default_model_config(conn))?
        }
    };

    let persisted = if existing.is_some() {
        state
            .db
            .with_conn(|conn| model_config_store::update_model_config(conn, &row, make_default))
    } else {
        state
            .db
            .with_conn(|conn| model_config_store::insert_model_config(conn, &row, make_default))
    };
    if let Err(err) = persisted {
        // 数据库失败时补偿钥匙串，避免留下孤儿 secret。
        // 补偿本身失败会与数据库不一致，必须随错误一起回传，不能只写日志。
        let mut error = err;
        if api_key.is_some() {
            match &previous_key {
                Some(old_key) => {
                    if let Err(restore_err) = state.secrets.set_api_key(&config_id, old_key) {
                        tracing::warn!(config_id = %config_id, error = %restore_err, "回滚钥匙串旧 Key 失败");
                        error = error.with_note(format!(
                            "补偿失败：钥匙串回滚旧 API Key 失败（{restore_err}），请检查系统钥匙串中的 API Key 是否与配置一致"
                        ));
                    }
                }
                None => {
                    if let Err(remove_err) = state.secrets.delete_api_key(&config_id) {
                        tracing::warn!(config_id = %config_id, error = %remove_err, "清理钥匙串新 Key 失败");
                        error = error.with_note(format!(
                            "补偿失败：钥匙串清理新 API Key 失败（{remove_err}），请检查系统钥匙串中是否残留该配置的 API Key"
                        ));
                    }
                }
            }
        }
        return Err(error);
    }

    state
        .db
        .with_conn(|conn| model_config_store::find_model_config_row(conn, &config_id))?
        .map(|row| row.to_view())
        .ok_or_else(|| AppError::Internal("保存后未能读回模型配置".into()))
}

#[tauri::command]
pub fn delete_model_config(state: State<'_, AppState>, config_id: String) -> AppResult<()> {
    let row = state
        .db
        .with_conn(|conn| model_config_store::find_model_config_row(conn, &config_id))?
        .ok_or_else(|| AppError::NotFound(format!("模型配置 {config_id} 不存在")))?;
    // 先删钥匙串、再删数据库；数据库失败时把 Key 放回去。
    let previous_key = if row.secret_ref.is_some() {
        let key = state.secrets.get_api_key(&config_id)?;
        state.secrets.delete_api_key(&config_id)?;
        key
    } else {
        None
    };
    if let Err(err) = state
        .db
        .with_conn(|conn| model_config_store::delete_model_config_row(conn, &config_id))
    {
        let mut error = err;
        if let Some(old_key) = previous_key
            && let Err(restore_err) = state.secrets.set_api_key(&config_id, &old_key)
        {
            tracing::warn!(config_id = %config_id, error = %restore_err, "删除失败后回滚钥匙串 Key 失败");
            error = error.with_note(format!(
                "补偿失败：钥匙串恢复 API Key 失败（{restore_err}），请检查系统钥匙串中的 API Key 是否与配置一致"
            ));
        }
        return Err(error);
    }
    Ok(())
}

/// 返回当前实际生效的模型配置：只有默认项生效，没有默认项即视为未配置。
/// 与发送时 `resolve_active_model`（无默认直接 `NotConfigured`）保持同一语义。
#[tauri::command]
pub fn get_effective_model_config(
    state: State<'_, AppState>,
) -> AppResult<Option<ModelConfigView>> {
    state.db.with_conn(|conn| {
        Ok(model_config_store::find_default_model_config_row(conn)?.map(|row| row.to_view()))
    })
}

#[tauri::command]
pub fn set_default_model_config(
    state: State<'_, AppState>,
    config_id: String,
) -> AppResult<Vec<ModelConfigView>> {
    state.db.with_conn(|conn| {
        model_config_store::set_default_model_config(conn, &config_id)?;
        Ok(())
    })?;
    list_model_configs(state)
}

/// 读取某个配置的明文 API Key，供用户在设置页点击「显示」时使用。
///
/// **这是 `secret_store` 中「命令返回值不得包含明文 Key」的唯一例外**：
/// 只在用户显式点击眼睛按钮时调用，返回值直接进输入框，不写日志、不进 toast、
/// 也不随 `list_model_configs` 批量返回。新增调用点前请确认符合这条约束。
#[tauri::command]
pub fn reveal_model_api_key(
    state: State<'_, AppState>,
    config_id: String,
) -> AppResult<Option<String>> {
    // 先确认配置存在，避免用任意字符串探测钥匙串。
    state
        .db
        .with_conn(|conn| model_config_store::find_model_config_row(conn, &config_id))?
        .ok_or_else(|| AppError::NotFound(format!("模型配置 {config_id} 不存在")))?;
    state.secrets.get_api_key(&config_id)
}

/// 发一次非流式最小请求验证连通性，不修改任何状态。
///
/// 传了 `model_id` 时用该模型和它的 `model_settings` 组装请求（`temperature` 用
/// `config.temperature`，`max_tokens` 取模型覆盖值）；不传则沿用主模型的最小请求
/// （`temperature = 0`、`max_tokens = 1`）。
#[tauri::command]
pub async fn test_model_config(
    state: State<'_, AppState>,
    config_id: String,
    model_id: Option<String>,
) -> AppResult<TestModelResult> {
    let config = state
        .db
        .with_conn(|conn| model_config_store::find_model_config_row(conn, &config_id))?
        .ok_or_else(|| AppError::NotFound(format!("模型配置 {config_id} 不存在")))?;
    let selected_model = model_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if let Some(model) = selected_model
        && !config.models.iter().any(|candidate| candidate == model)
    {
        return Err(AppError::InvalidInput(format!(
            "模型 {model} 不在配置「{}」的模型列表中",
            config.name
        )));
    }
    // 空模型列表的配置没有可测的主模型。
    if selected_model.is_none() && config.model.is_empty() {
        return Ok(TestModelResult {
            ok: false,
            message: "该配置还没有模型，请先添加".into(),
            latency_ms: 0,
        });
    }
    let api_key = match state.secrets.get_api_key(&config_id)? {
        Some(api_key) => api_key,
        None => {
            return Ok(TestModelResult {
                ok: false,
                message: "尚未保存 API Key".into(),
                latency_ms: 0,
            });
        }
    };

    let provider = crate::llm::create_provider_with_headers(
        &config.api_format,
        config.base_url.clone(),
        api_key,
        config.custom_headers.clone(),
    )?;
    // 指定模型时按该模型自己的设置组装请求：温度取厂商层值，
    // 输出上限只取该模型的覆盖值，未覆盖时交给服务端默认。
    let (model, temperature, max_tokens) = match selected_model {
        Some(model) => (
            model.to_string(),
            config.temperature,
            config
                .model_settings
                .get(model)
                .and_then(|setting| setting.max_output_tokens),
        ),
        // 主模型走最小请求：max_tokens=1 才能快速判定连通性。
        None => (config.model.clone(), 0.0, Some(1)),
    };
    let request = ChatRequest {
        model,
        messages: vec![ChatMessage {
            role: ChatRole::User,
            content: Some("ping".into()),
            media: Vec::new(),
            tool_calls: None,
            tool_call_id: None,
        }],
        temperature,
        max_tokens,
        stream: false,
        tools: None,
        tool_choice: None,
        // 连通性测试只发最小请求：思考预算与 max_tokens 过小互斥，带上反而会假失败。
        reasoning: None,
        extra_params: Default::default(),
    };
    let started = Instant::now();
    let outcome = provider.send_once(request).await;
    let latency_ms = started.elapsed().as_millis() as u64;
    Ok(match outcome {
        Ok(_) => TestModelResult {
            ok: true,
            message: "连接成功".into(),
            latency_ms,
        },
        Err(err) => TestModelResult {
            ok: false,
            message: err.to_string(),
            latency_ms,
        },
    })
}

/// 拉取 OpenAI 兼容服务的模型列表，供模型名输入框提供候选。
#[tauri::command]
pub async fn list_available_models(
    state: State<'_, AppState>,
    base_url: String,
    api_key: Option<String>,
    config_id: Option<String>,
    custom_headers: Option<Vec<ModelConfigHeader>>,
) -> AppResult<Vec<String>> {
    let base_url = base_url.trim().to_string();
    validate_base_url(&base_url)?;
    let headers = resolve_request_headers(&state, custom_headers, config_id.as_deref())?;
    let provided_key = api_key
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let api_key = match provided_key {
        Some(key) => Some(key),
        None => match config_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            Some(config_id) => state.secrets.get_api_key(config_id)?,
            None => None,
        },
    };

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|err| AppError::Llm(format!("初始化 HTTP 客户端失败: {err}")))?;
    let url = format!("{}/models", base_url.trim_end_matches('/'));
    let mut request = client.get(url);
    if let Some(api_key) = api_key {
        request = request.bearer_auth(api_key);
    }
    request = crate::llm::apply_custom_headers(request, &headers);
    let response = request.send().await.map_err(|err| {
        // 与「测试模型」保持同一条中文转译路径：网络类错误给出
        // 「无法连接模型服务（host），请检查网络…」而不是裸 reqwest 英文。
        AppError::Llm(crate::llm::openai_compatible::friendly_model_error(
            &format!("{}/models", base_url.trim_end_matches('/')),
            &err.to_string(),
        ))
    })?;
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    if !status.is_success() {
        let preview: String = body.chars().take(200).collect();
        return Err(AppError::Llm(format!(
            "获取模型列表失败（HTTP {status}）：{preview}"
        )));
    }
    parse_model_ids(&body)
}

/// 单个模型的元信息；字段缺省表示该服务端没有提供。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    /// 服务端声明的上下文窗口；常见于 OpenRouter / vLLM / LM Studio。
    pub context_window: Option<i64>,
    /// 服务端声明的最大输出 token。
    pub max_output_tokens: Option<i64>,
    /// 服务端声明的输入模态（如 `["text","image"]`）。
    pub input_modalities: Vec<String>,
}

/// 从 `{ data: [{ id, context_length, max_completion_tokens, architecture }] }` 里
/// 抽出模型元信息。不同网关字段各不相同，认不出就是 `None`，不猜。
fn parse_model_infos(body: &str) -> AppResult<Vec<ModelInfo>> {
    let value: serde_json::Value = serde_json::from_str(body)
        .map_err(|_| AppError::Llm("模型列表返回格式不合法".into()))?;
    let data = value
        .get("data")
        .and_then(|value| value.as_array())
        .ok_or_else(|| AppError::Llm("模型列表返回格式不合法".into()))?;
    let mut infos: Vec<ModelInfo> = data
        .iter()
        .filter_map(|item| {
            let id = item.get("id").and_then(|value| value.as_str())?.trim();
            if id.is_empty() {
                return None;
            }
            // 各家字段名不一致，按常见别名依次尝试。
            let context_window = ["context_length", "context_window", "max_context_length"]
                .iter()
                .find_map(|key| item.get(*key).and_then(|value| value.as_i64()))
                .filter(|value| *value > 0);
            let max_output_tokens = ["max_completion_tokens", "max_output_tokens"]
                .iter()
                .find_map(|key| item.get(*key).and_then(|value| value.as_i64()))
                .filter(|value| *value > 0);
            let input_modalities = item
                .pointer("/architecture/input_modalities")
                .and_then(|value| value.as_array())
                .map(|values| {
                    values
                        .iter()
                        .filter_map(|value| value.as_str())
                        .map(str::to_string)
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            Some(ModelInfo {
                id: id.to_string(),
                context_window,
                max_output_tokens,
                input_modalities,
            })
        })
        .collect();
    infos.sort_by(|left, right| left.id.cmp(&right.id));
    infos.dedup_by(|left, right| left.id == right.id);
    Ok(infos)
}

/// 拉取模型列表并带上服务端声明的元信息，供模型设置表单自动带出上下文窗口等字段。
///
/// 与 `list_available_models` 共用鉴权与错误口径；元信息缺失时前端自行降级。
#[tauri::command]
pub async fn list_model_infos(
    state: State<'_, AppState>,
    base_url: String,
    api_key: Option<String>,
    config_id: Option<String>,
    custom_headers: Option<Vec<ModelConfigHeader>>,
) -> AppResult<Vec<ModelInfo>> {
    let base_url = base_url.trim().to_string();
    validate_base_url(&base_url)?;
    let headers = resolve_request_headers(&state, custom_headers, config_id.as_deref())?;
    let provided_key = api_key
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let api_key = match provided_key {
        Some(key) => Some(key),
        None => match config_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            Some(config_id) => state.secrets.get_api_key(config_id)?,
            None => None,
        },
    };

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|err| AppError::Llm(format!("初始化 HTTP 客户端失败: {err}")))?;
    let url = format!("{}/models", base_url.trim_end_matches('/'));
    let mut request = client.get(url);
    if let Some(api_key) = api_key {
        request = request.bearer_auth(api_key);
    }
    request = crate::llm::apply_custom_headers(request, &headers);
    let response = request.send().await.map_err(|err| {
        // 与「测试模型」保持同一条中文转译路径：网络类错误给出
        // 「无法连接模型服务（host），请检查网络…」而不是裸 reqwest 英文。
        AppError::Llm(crate::llm::openai_compatible::friendly_model_error(
            &format!("{}/models", base_url.trim_end_matches('/')),
            &err.to_string(),
        ))
    })?;
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    if !status.is_success() {
        let preview: String = body.chars().take(200).collect();
        return Err(AppError::Llm(format!(
            "获取模型列表失败（HTTP {status}）：{preview}"
        )));
    }
    parse_model_infos(&body)
}

/// 按 5 层优先级解析模型元信息（见 `llm::model_metadata` 的模块文档）。
///
/// 第 1 层「用户自定义」不在后端判断：调用方（设置对话框）只把结果填进用户
/// 没碰过的字段。第 4 层的缓存读写在命令里完成，解析本身保持纯逻辑。
///
/// `allow_remote` 缺省为 `true`；传 `false` 可跳过云端探测（离线/隐私场景）。
#[tauri::command]
pub async fn resolve_model_metadata(
    state: State<'_, AppState>,
    model_id: String,
    gateway: Option<GatewayMetadata>,
    allow_remote: Option<bool>,
) -> AppResult<ResolvedModelMetadata> {
    let model_id = model_id.trim().to_string();
    if model_id.is_empty() {
        return Err(AppError::InvalidInput("模型名不能为空".into()));
    }
    let model_key = model_metadata::normalize_model_key(&model_id);
    // 连接守卫不能跨 await，这里读到的缓存先取出来再放开。
    let cached = state
        .db
        .with_conn(|conn| model_metadata_store::find_cached_model_metadata(conn, &model_key))?;

    let resolution = model_metadata::resolve_model_metadata(
        &model_id,
        gateway.as_ref(),
        cached.as_ref(),
        allow_remote.unwrap_or(true),
    )
    .await;

    if let Some(entry) = resolution.cache_entry {
        // 写缓存失败不影响本次结果：它只是下次的加速手段。
        if let Err(error) = state
            .db
            .with_conn(|conn| model_metadata_store::upsert_cached_model_metadata(conn, &entry))
        {
            tracing::warn!(model = %model_key, error = %error, "写入模型元信息缓存失败");
        }
    }

    Ok(resolution.metadata)
}

/// 解析 OpenAI 兼容的 `{ "data": [{ "id": "..." }] }`，去重排序。
fn parse_model_ids(body: &str) -> AppResult<Vec<String>> {
    let value: serde_json::Value = serde_json::from_str(body)
        .map_err(|_| AppError::Llm("模型列表返回格式不合法".into()))?;
    let data = value
        .get("data")
        .and_then(|value| value.as_array())
        .ok_or_else(|| AppError::Llm("模型列表返回格式不合法".into()))?;
    let mut ids: Vec<String> = data
        .iter()
        .filter_map(|item| item.get("id").and_then(|value| value.as_str()))
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .collect();
    ids.sort();
    ids.dedup();
    Ok(ids)
}

#[cfg(test)]
mod tests {
    use super::{
        normalize_model_settings, normalize_models, parse_model_ids, parse_model_infos,
        resolve_models, validate_base_url,
    };
    use crate::error::AppError;
    use crate::store::models::ModelSetting;
    use std::collections::BTreeMap;

    fn setting(supports_reasoning: bool, effort: Option<&str>) -> ModelSetting {
        ModelSetting {
            supports_reasoning,
            reasoning_effort: effort.map(str::to_string),
            ..ModelSetting::default()
        }
    }

    fn assert_valid(base_url: &str) {
        assert!(
            validate_base_url(base_url).is_ok(),
            "{base_url} 应通过校验"
        );
    }

    fn assert_invalid(base_url: &str) {
        assert!(
            matches!(validate_base_url(base_url), Err(AppError::InvalidInput(_))),
            "{base_url} 应被拒绝"
        );
    }

    #[test]
    fn accepts_http_and_https_including_local_and_private_hosts() {
        for url in [
            "http://127.0.0.1:11434/v1",
            "http://localhost:8080/v1",
            "http://192.168.1.10:8000/v1",
            "http://10.0.0.5/v1",
            "https://api.openai.com/v1",
            "https://example.com",
            "https://[::1]:8080/v1",
        ] {
            assert_valid(url);
        }
    }

    #[test]
    fn rejects_other_schemes() {
        for url in [
            "ftp://example.com/v1",
            "file:///etc/passwd",
            "ws://example.com/v1",
            "javascript:alert(1)",
        ] {
            assert_invalid(url);
        }
    }

    #[test]
    fn rejects_malformed_or_hostless_urls() {
        for url in [
            "not a url",
            "://example.com/v1",
            "http://",
            "https://:8080/v1",
            // WHATWG 会把首个路径段当主机名，必须按原始字符串拒绝。
            "http:///path",
            "https:///v1",
            "HTTP:///v1",
            // 单斜杠写法同样会被解析成主机名，必须与表单口径一致地拒绝。
            "http:/path",
            "https:/v1",
            "HTTP:/v1",
        ] {
            assert_invalid(url);
        }
    }

    #[test]
    fn missing_scheme_reports_protocol_hint() {
        // 与 mock、表单保持同一口径：无协议时给出可操作的提示，而不是空 scheme。
        let error = validate_base_url("://example.com/v1").expect_err("应拒绝缺少协议的地址");
        assert!(error.to_string().contains("缺少协议"));
    }

    #[test]
    fn resolve_models_accepts_models_without_legacy_model() {
        // 回归：传了 models 时不应再强制要求 model。
        let models = resolve_models(Some(&["deepseek-chat".into()]), "").expect("应接受 models");
        assert_eq!(models, vec!["deepseek-chat"]);
    }

    #[test]
    fn resolve_models_falls_back_to_legacy_model() {
        let models = resolve_models(None, " deepseek-chat ").expect("应接受旧 model 字段");
        assert_eq!(models, vec!["deepseek-chat"]);
        // 空模型列表是合法状态（新建厂商可还没有模型）。
        assert_eq!(resolve_models(None, "   ").expect("空列表应放行"), Vec::<String>::new());
    }

    #[test]
    fn normalize_models_trims_and_dedupes_in_first_seen_order() {
        let models = normalize_models(&[
            " deepseek-chat ".into(),
            "deepseek-reasoner".into(),
            "deepseek-chat".into(),
            "   ".into(),
        ])
        .expect("应归一化成功");
        assert_eq!(models, vec!["deepseek-chat", "deepseek-reasoner"]);
    }

    #[test]
    fn normalize_models_allows_empty_list() {
        // 新建厂商可先不挂模型；发送前由链路校验兜底。
        assert_eq!(
            normalize_models(&[" ".into(), "".into()]).expect("空列表应放行"),
            Vec::<String>::new()
        );
    }

    #[test]
    fn parses_model_ids_with_sort_and_dedup() {
        let ids = parse_model_ids(r#"{"data":[{"id":"b"},{"id":"a"},{"id":"b"}]}"#)
            .expect("解析模型列表失败");
        assert_eq!(ids, vec!["a", "b"]);
    }

    #[test]
    fn model_list_requires_data_array() {
        assert!(matches!(
            parse_model_ids(r#"{"models":[]}"#),
            Err(AppError::Llm(_))
        ));
        assert!(matches!(
            parse_model_ids("not json"),
            Err(AppError::Llm(_))
        ));
        assert_eq!(parse_model_ids(r#"{"data":[]}"#).unwrap(), Vec::<String>::new());
    }

    #[test]
    fn normalize_model_settings_prunes_removed_models_and_clears_unsupported_effort() {
        let mut input = BTreeMap::new();
        input.insert("keep".to_string(), setting(true, Some("high")));
        input.insert("removed".to_string(), setting(true, Some("low")));
        input.insert("no-reasoning".to_string(), setting(false, Some("medium")));
        let models = vec!["keep".to_string(), "no-reasoning".to_string()];

        let normalized = normalize_model_settings(Some(input), None, &models).expect("应归一化成功");
        assert_eq!(normalized.len(), 2);
        assert_eq!(
            normalized.get("keep").and_then(|item| item.reasoning_effort.as_deref()),
            Some("high")
        );
        assert_eq!(normalized["no-reasoning"].reasoning_effort, None);
        assert!(!normalized.contains_key("removed"));
    }

    #[test]
    fn normalize_model_settings_rejects_invalid_effort_and_keeps_existing_on_none() {
        let mut input = BTreeMap::new();
        input.insert("model-a".to_string(), setting(true, Some("bogus")));
        assert!(matches!(
            normalize_model_settings(Some(input), None, &["model-a".to_string()]),
            Err(AppError::InvalidInput(_))
        ));

        let mut existing = BTreeMap::new();
        existing.insert("model-a".to_string(), setting(true, Some("low")));
        let kept = normalize_model_settings(None, Some(&existing), &["model-a".to_string()])
            .expect("未传时应保留旧值");
        assert_eq!(
            kept.get("model-a").and_then(|item| item.reasoning_effort.as_deref()),
            Some("low")
        );
    }

    #[test]
    fn normalize_model_settings_validates_dialect_against_allow_list() {
        let mut input = BTreeMap::new();
        input.insert(
            "model-a".to_string(),
            ModelSetting {
                reasoning_dialect: "openai".into(),
                ..ModelSetting::default()
            },
        );
        let normalized =
            normalize_model_settings(Some(input), None, &["model-a".to_string()]).expect("应通过");
        assert_eq!(normalized["model-a"].reasoning_dialect, "openai");

        let mut invalid = BTreeMap::new();
        invalid.insert(
            "model-a".to_string(),
            ModelSetting {
                reasoning_dialect: "bogus".into(),
                ..ModelSetting::default()
            },
        );
        assert!(matches!(
            normalize_model_settings(Some(invalid), None, &["model-a".to_string()]),
            Err(AppError::InvalidInput(_))
        ));
    }

    #[test]
    fn normalize_model_settings_trims_and_dedupes_reasoning_levels_without_whitelist() {
        let mut input = BTreeMap::new();
        input.insert(
            "model-a".to_string(),
            ModelSetting {
                reasoning_levels: vec![
                    " off ".into(),
                    "custom-level".into(),
                    "custom-level".into(),
                    "".into(),
                ],
                ..ModelSetting::default()
            },
        );
        let normalized =
            normalize_model_settings(Some(input), None, &["model-a".to_string()]).expect("应通过");
        assert_eq!(
            normalized["model-a"].reasoning_levels,
            vec!["off".to_string(), "custom-level".to_string()]
        );
    }

    #[test]
    fn parse_model_infos_reads_known_metadata_aliases() {
        // OpenRouter 风格：context_length + architecture.input_modalities。
        let body = r#"{"data":[
            {"id":"z-model","context_length":200000,"architecture":{"input_modalities":["text","image"]}},
            {"id":"a-model","context_window":128000,"max_completion_tokens":8192},
            {"id":"bare-model"}
        ]}"#;
        let infos = parse_model_infos(body).expect("应解析成功");
        assert_eq!(infos.len(), 3);
        // 按 id 排序：a-model 在前。
        assert_eq!(infos[0].id, "a-model");
        assert_eq!(infos[0].context_window, Some(128_000));
        assert_eq!(infos[0].max_output_tokens, Some(8192));
        assert_eq!(infos[1].id, "bare-model");
        assert_eq!(infos[1].context_window, None, "没有元信息时保持 None，不猜");
        assert!(infos[1].input_modalities.is_empty());
        assert_eq!(infos[2].id, "z-model");
        assert_eq!(infos[2].context_window, Some(200_000));
        assert_eq!(infos[2].input_modalities, vec!["text", "image"]);
    }

    #[test]
    fn parse_model_infos_rejects_malformed_and_skips_blank_ids() {
        assert!(parse_model_infos(r#"{"nope":1}"#).is_err());
        let blank = r#"{"data":[{"id":"  "},{"id":"ok"}]}"#;
        let infos = parse_model_infos(blank).expect("应解析成功");
        assert_eq!(infos.len(), 1);
        assert_eq!(infos[0].id, "ok");
    }

    #[test]
    fn normalize_model_settings_accepts_model_level_temperature_and_param_name() {
        let mut input = BTreeMap::new();
        let mut entry = setting(true, Some("high"));
        entry.temperature = Some(1.2);
        entry.max_tokens = Some(4096);
        entry.reasoning_param_name = Some("  reasoning_effort  ".to_string());
        input.insert("model-a".to_string(), entry);

        let normalized =
            normalize_model_settings(Some(input), None, &["model-a".to_string()])
                .expect("应归一化成功");
        let kept = &normalized["model-a"];
        assert_eq!(kept.temperature, Some(1.2));
        assert_eq!(kept.max_tokens, Some(4096));
        // 自定义字段名要去掉首尾空白。
        assert_eq!(kept.reasoning_param_name.as_deref(), Some("reasoning_effort"));
    }

    #[test]
    fn normalize_model_settings_rejects_out_of_range_temperature() {
        let mut input = BTreeMap::new();
        let mut entry = setting(true, None);
        entry.temperature = Some(3.0);
        input.insert("model-a".to_string(), entry);
        assert!(matches!(
            normalize_model_settings(Some(input), None, &["model-a".to_string()]),
            Err(AppError::InvalidInput(_))
        ));

        // 负数与 NaN 也要拒绝。
        for bad in [-0.1_f64, f64::NAN] {
            let mut input = BTreeMap::new();
            let mut entry = setting(true, None);
            entry.temperature = Some(bad);
            input.insert("model-a".to_string(), entry);
            assert!(normalize_model_settings(Some(input), None, &["model-a".to_string()]).is_err());
        }
    }

    #[test]
    fn normalize_model_settings_drops_blank_param_name() {
        let mut input = BTreeMap::new();
        let mut entry = setting(true, None);
        entry.reasoning_param_name = Some("   ".to_string());
        input.insert("model-a".to_string(), entry);
        let normalized =
            normalize_model_settings(Some(input), None, &["model-a".to_string()]).expect("应成功");
        assert_eq!(
            normalized["model-a"].reasoning_param_name, None,
            "空白字段名应视为未填写"
        );
    }
}
