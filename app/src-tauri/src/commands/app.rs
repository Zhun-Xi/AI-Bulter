//! 应用元信息与聊天过程配置命令。

use rusqlite::{OptionalExtension, params};
use tauri::State;

use crate::AppState;
use crate::error::{AppError, AppResult};
use crate::session::now_millis;
use crate::store::db::Database;
use crate::store::models::{AppMeta, ChatProcessSettings};

const CHAT_PROCESS_SETTINGS_KEY: &str = "chat_process_settings";

/// 从 `app_settings` 读取聊天过程配置；缺失或损坏时回退默认值，不阻断对话。
pub fn load_chat_process_settings(db: &Database) -> ChatProcessSettings {
    let raw = db.with_conn(|conn| {
        Ok(conn
            .query_row(
                "SELECT value FROM app_settings WHERE key = ?1",
                [CHAT_PROCESS_SETTINGS_KEY],
                |row| row.get::<_, String>(0),
            )
            .optional()?)
    });
    match raw {
        Ok(Some(text)) => serde_json::from_str::<ChatProcessSettings>(&text)
            .map(normalize_chat_process_settings)
            .unwrap_or_default(),
        _ => ChatProcessSettings::default(),
    }
}

fn normalize_chat_process_settings(mut settings: ChatProcessSettings) -> ChatProcessSettings {
    settings.summary_model_config_id = settings
        .summary_model_config_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    settings.summary_model = settings
        .summary_model
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    settings.thinking_summary_interval_ms = settings.thinking_summary_interval_ms.clamp(2_000, 60_000);
    settings.thinking_summary_window_ms = settings.thinking_summary_window_ms.clamp(1_000, 60_000);
    settings.min_summary_show_ms = settings.min_summary_show_ms.clamp(500, 15_000);
    settings
}

#[tauri::command]
pub fn get_app_meta(state: State<'_, AppState>) -> AppResult<AppMeta> {
    Ok(AppMeta {
        version: env!("CARGO_PKG_VERSION").to_string(),
        data_dir: state.data_dir.display().to_string(),
        platform: std::env::consts::OS.to_string(),
    })
}

#[tauri::command]
pub fn get_chat_process_settings(state: State<'_, AppState>) -> AppResult<ChatProcessSettings> {
    Ok(load_chat_process_settings(&state.db))
}

#[tauri::command]
pub fn save_chat_process_settings(
    state: State<'_, AppState>,
    settings: ChatProcessSettings,
) -> AppResult<ChatProcessSettings> {
    let normalized = normalize_chat_process_settings(settings);
    let encoded = serde_json::to_string(&normalized)
        .map_err(|err| AppError::Internal(format!("序列化聊天过程配置失败: {err}")))?;
    let now = now_millis();
    state.db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO app_settings (key, value, updated_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            params![CHAT_PROCESS_SETTINGS_KEY, encoded, now],
        )?;
        Ok(())
    })?;
    Ok(normalized)
}
