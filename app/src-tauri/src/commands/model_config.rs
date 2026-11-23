//! 模型配置与连通性测试命令。

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use tauri::State;

use crate::AppState;
use crate::error::{AppError, AppResult};
use crate::llm::openai_compatible::OpenAiCompatibleProvider;
use crate::llm::provider::{ChatMessage, ChatProvider, ChatRequest};
use crate::llm::reasoning::{ALL_DIALECT_IDS, ALL_EFFORT_IDS};
use crate::llm::secret_store::secret_ref_for_config;
use crate::session::now_millis;
use crate::store::model_config_store::{self, ModelConfigRow};
use crate::store::models::{
    ChatRole, ModelConfigInput, ModelConfigView, ModelSetting, TestModelResult,
};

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
    if models.is_empty() {
        return Err(AppError::InvalidInput("至少选择一个模型".into()));
    }
    Ok(models)
}

/// `models` 是权威列表；只有未传 `models` 时才回退到旧的 `model` 字段。
fn resolve_models(models: Option<&[String]>, fallback_model: &str) -> AppResult<Vec<String>> {
    match models {
        Some(entries) => normalize_models(entries),
        None => {
            let model = fallback_model.trim();
            if model.is_empty() {
                return Err(AppError::InvalidInput("至少选择一个模型".into()));
            }
            Ok(vec![model.to_string()])
        }
    }
}

/// 归一化模型级设置：剪掉已不在 `models` 中的条目，校验强度，不支持思考的模型清空强度。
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
        let reasoning_effort = setting
            .reasoning_effort
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| normalize_choice(Some(value), "off", ALL_EFFORT_IDS, "思考强度"))
            .transpose()?;
        normalized.insert(
            model,
            ModelSetting {
                supports_reasoning: setting.supports_reasoning,
                reasoning_effort: if setting.supports_reasoning {
                    reasoning_effort
                } else {
                    None
                },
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
    if name.is_empty() || base_url.is_empty() {
        return Err(AppError::InvalidInput(
            "名称和 base_url 不能为空".into(),
        ));
    }
    // `models` 是权威列表，`model` 仅作旧调用方的回退；主模型恒取 `models[0]`。
    let models = resolve_models(input.models.as_deref(), &input.model)?;
    validate_base_url(&base_url)?;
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

    let reasoning_dialect = normalize_choice(
        input.reasoning_dialect.as_deref(),
        existing
            .as_ref()
            .map(|row| row.reasoning_dialect.as_str())
            .unwrap_or("none"),
        ALL_DIALECT_IDS,
        "推理参数格式",
    )?;
    let reasoning_effort = normalize_choice(
        input.reasoning_effort.as_deref(),
        existing
            .as_ref()
            .map(|row| row.reasoning_effort.as_str())
            .unwrap_or("off"),
        ALL_EFFORT_IDS,
        "思考强度",
    )?;
    let extra_params = match &input.extra_params {
        Some(entries) => crate::llm::extra_params::validate_extra_params(entries)?,
        None => existing
            .as_ref()
            .map(|row| row.extra_params.clone())
            .unwrap_or_default(),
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
        model: models[0].clone(),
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
        reasoning_dialect,
        reasoning_effort,
        model_settings,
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

/// 发一次非流式 `chat/completions`（`max_tokens = 1`）验证连通性，不修改任何状态。
#[tauri::command]
pub async fn test_model_config(
    state: State<'_, AppState>,
    config_id: String,
) -> AppResult<TestModelResult> {
    let config = state
        .db
        .with_conn(|conn| model_config_store::find_model_config_row(conn, &config_id))?
        .ok_or_else(|| AppError::NotFound(format!("模型配置 {config_id} 不存在")))?;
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

    let provider = OpenAiCompatibleProvider::new(config.base_url.clone(), api_key)?;
    let request = ChatRequest {
        model: config.model.clone(),
        messages: vec![ChatMessage {
            role: ChatRole::User,
            content: Some("ping".into()),
            tool_calls: None,
            tool_call_id: None,
        }],
        temperature: 0.0,
        max_tokens: Some(1),
        stream: false,
        tools: None,
        tool_choice: None,
        // 连通性测试只发最小请求：思考预算与 max_tokens=1 互斥，带上反而会假失败。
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
) -> AppResult<Vec<String>> {
    let base_url = base_url.trim().to_string();
    validate_base_url(&base_url)?;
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
    let response = request
        .send()
        .await
        .map_err(|err| AppError::Llm(format!("获取模型列表失败: {err}")))?;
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
        normalize_model_settings, normalize_models, parse_model_ids, resolve_models,
        validate_base_url,
    };
    use crate::error::AppError;
    use crate::store::models::ModelSetting;
    use std::collections::BTreeMap;

    fn setting(supports_reasoning: bool, effort: Option<&str>) -> ModelSetting {
        ModelSetting {
            supports_reasoning,
            reasoning_effort: effort.map(str::to_string),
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
        assert!(matches!(
            resolve_models(None, "   "),
            Err(AppError::InvalidInput(_))
        ));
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
    fn normalize_models_rejects_empty_list() {
        assert!(matches!(
            normalize_models(&[" ".into(), "".into()]),
            Err(AppError::InvalidInput(_))
        ));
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
}
