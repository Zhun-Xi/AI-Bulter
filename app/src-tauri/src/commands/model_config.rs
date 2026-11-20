//! 模型配置与连通性测试命令。

use std::time::Instant;

use tauri::State;

use crate::AppState;
use crate::error::{AppError, AppResult};
use crate::llm::openai_compatible::OpenAiCompatibleProvider;
use crate::llm::provider::{ChatMessage, ChatProvider, ChatRequest};
use crate::llm::secret_store::secret_ref_for_config;
use crate::session::now_millis;
use crate::store::model_config_store::{self, ModelConfigRow};
use crate::store::models::{ChatRole, ModelConfigInput, ModelConfigView, TestModelResult};

#[tauri::command]
pub fn list_model_configs(state: State<'_, AppState>) -> AppResult<Vec<ModelConfigView>> {
    state.db.with_conn(|conn| {
        Ok(model_config_store::list_model_config_rows(conn)?
            .iter()
            .map(ModelConfigRow::to_view)
            .collect())
    })
}

#[tauri::command]
pub fn save_model_config(
    state: State<'_, AppState>,
    input: ModelConfigInput,
) -> AppResult<ModelConfigView> {
    let name = input.name.trim().to_string();
    let base_url = input.base_url.trim().to_string();
    let model = input.model.trim().to_string();
    if name.is_empty() || base_url.is_empty() || model.is_empty() {
        return Err(AppError::InvalidInput(
            "名称、base_url 与模型名都不能为空".into(),
        ));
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
        model,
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
        if api_key.is_some() {
            match &previous_key {
                Some(old_key) => {
                    if let Err(restore_err) = state.secrets.set_api_key(&config_id, old_key) {
                        tracing::warn!(config_id = %config_id, error = %restore_err, "回滚钥匙串旧 Key 失败");
                    }
                }
                None => {
                    if let Err(remove_err) = state.secrets.delete_api_key(&config_id) {
                        tracing::warn!(config_id = %config_id, error = %remove_err, "清理钥匙串新 Key 失败");
                    }
                }
            }
        }
        return Err(err);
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
        if let Some(old_key) = previous_key
            && let Err(restore_err) = state.secrets.set_api_key(&config_id, &old_key)
        {
            tracing::warn!(config_id = %config_id, error = %restore_err, "删除失败后回滚钥匙串 Key 失败");
        }
        return Err(err);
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
