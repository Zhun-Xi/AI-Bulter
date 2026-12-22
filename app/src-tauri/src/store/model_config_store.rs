//! 模型配置仓储：默认项唯一性由事务保证；API Key 只以 `secret_ref` 的形式记录。

use std::collections::BTreeMap;

use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};

use crate::error::{AppError, AppResult};

use super::models::{ModelConfigExtraParam, ModelConfigHeader, ModelConfigView, ModelSetting};

/// 与迁移默认值保持一致；新建配置未显式指定时使用。
pub const DEFAULT_CONTEXT_WINDOW: i64 = 65536;

#[derive(Debug, Clone)]
pub struct ModelConfigRow {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub model: String,
    pub models: Vec<String>,
    pub secret_ref: Option<String>,
    pub temperature: f64,
    pub max_tokens: Option<i64>,
    pub is_default: bool,
    pub context_window: i64,
    /// 协议格式：`chat` / `responses`。
    pub api_format: String,
    /// 模型级覆盖；序列化为 JSON 对象保存。
    pub model_settings: BTreeMap<String, ModelSetting>,
    /// 供应商预设 id（如 `openai` / `deepseek` / `custom`）；旧数据为 None。
    pub preset_id: Option<String>,
    /// 自定义 HTTP 请求头列表（每项含启用开关）。
    pub custom_headers: Vec<ModelConfigHeader>,
    pub extra_params: Vec<ModelConfigExtraParam>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl ModelConfigRow {
    pub fn to_view(&self) -> ModelConfigView {
        ModelConfigView {
            id: self.id.clone(),
            name: self.name.clone(),
            base_url: self.base_url.clone(),
            model: self.model.clone(),
            models: self.models.clone(),
            temperature: self.temperature,
            max_tokens: self.max_tokens,
            context_window: self.context_window,
            api_format: self.api_format.clone(),
            model_settings: self.model_settings.clone(),
            preset_id: self.preset_id.clone(),
            custom_headers: self.custom_headers.clone(),
            extra_params: self.extra_params.clone(),
            is_default: self.is_default,
            has_api_key: self.secret_ref.is_some(),
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

/// 读取列清单。`reasoning_dialect` / `reasoning_effort` 两列仍留在数据库里，
/// 但代码不再读写——保留列是为了避免破坏性迁移与旧数据回滚，推理参数已下放到
/// `model_settings`（键为模型名）里的模型级配置。
const CONFIG_COLUMNS: &str = "id, name, base_url, model, secret_ref, temperature, max_tokens, \
     is_default, created_at, updated_at, context_window, extra_params, models, model_settings, \
     api_format, preset_id, custom_headers";

fn map_row(row: &Row<'_>) -> rusqlite::Result<ModelConfigRow> {
    let extra_params_text: String = row.get(11)?;
    let models_text: String = row.get(12)?;
    let model_settings_text: String = row.get(13)?;
    let api_format: Option<String> = row.get(14)?;
    let preset_id: Option<String> = row.get(15)?;
    let custom_headers_text: Option<String> = row.get(16)?;
    Ok(ModelConfigRow {
        id: row.get(0)?,
        name: row.get(1)?,
        base_url: row.get(2)?,
        model: row.get(3)?,
        secret_ref: row.get(4)?,
        temperature: row.get(5)?,
        max_tokens: row.get(6)?,
        is_default: row.get::<_, i64>(7)? != 0,
        created_at: row.get(8)?,
        updated_at: row.get(9)?,
        context_window: row.get(10)?,
        extra_params: serde_json::from_str(&extra_params_text).unwrap_or_default(),
        models: serde_json::from_str(&models_text).unwrap_or_default(),
        model_settings: serde_json::from_str(&model_settings_text).unwrap_or_default(),
        api_format: api_format.unwrap_or_else(crate::store::models::default_api_format),
        preset_id,
        custom_headers: custom_headers_text
            .as_deref()
            .and_then(|text| serde_json::from_str(text).ok())
            .unwrap_or_default(),
    })
}

pub fn list_model_config_rows(conn: &Connection) -> AppResult<Vec<ModelConfigRow>> {
    let sql = format!(
        "SELECT {CONFIG_COLUMNS} FROM model_configs ORDER BY is_default DESC, updated_at DESC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], map_row)?;
    let mut configs = Vec::new();
    for row in rows {
        configs.push(row?);
    }
    Ok(configs)
}

pub fn find_model_config_row(
    conn: &Connection,
    config_id: &str,
) -> AppResult<Option<ModelConfigRow>> {
    let sql = format!("SELECT {CONFIG_COLUMNS} FROM model_configs WHERE id = ?1");
    Ok(conn.query_row(&sql, [config_id], map_row).optional()?)
}

pub fn find_default_model_config_row(conn: &Connection) -> AppResult<Option<ModelConfigRow>> {
    let sql = format!(
        "SELECT {CONFIG_COLUMNS} FROM model_configs WHERE is_default = 1 ORDER BY updated_at DESC LIMIT 1"
    );
    Ok(conn.query_row(&sql, [], map_row).optional()?)
}

pub fn has_default_model_config(conn: &Connection) -> AppResult<bool> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM model_configs WHERE is_default = 1",
        [],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

pub fn insert_model_config(
    conn: &mut Connection,
    row: &ModelConfigRow,
    make_default: bool,
) -> AppResult<()> {
    let tx = conn.transaction()?;
    // 至少要有一套默认配置：没有默认项时，新配置自动成为默认。
    let has_default: bool = tx.query_row(
        "SELECT COUNT(*) FROM model_configs WHERE is_default = 1",
        [],
        |row| row.get::<_, i64>(0),
    )? > 0;
    let is_default = make_default || !has_default;
    if is_default {
        clear_default_flag(&tx)?;
    }
    let extra_params =
        serde_json::to_string(&row.extra_params).unwrap_or_else(|_| "[]".to_string());
    let custom_headers =
        serde_json::to_string(&row.custom_headers).unwrap_or_else(|_| "[]".to_string());
    let models = serde_json::to_string(&row.models).unwrap_or_else(|_| "[]".to_string());
    let model_settings =
        serde_json::to_string(&row.model_settings).unwrap_or_else(|_| "{}".to_string());
    // 推理两列已废弃但仍留在表里，插入时不写，交给列默认值，避免破坏性迁移。
    tx.execute(
        "INSERT INTO model_configs \
         (id, name, base_url, model, secret_ref, temperature, max_tokens, is_default, created_at, updated_at, context_window, extra_params, models, model_settings, api_format, preset_id, custom_headers) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
        params![
            row.id,
            row.name,
            row.base_url,
            row.model,
            row.secret_ref,
            row.temperature,
            row.max_tokens,
            if is_default { 1_i64 } else { 0_i64 },
            row.created_at,
            row.updated_at,
            row.context_window,
            extra_params,
            models,
            model_settings,
            row.api_format,
            row.preset_id,
            custom_headers
        ],
    )?;
    tx.commit()?;
    Ok(())
}

pub fn update_model_config(
    conn: &mut Connection,
    row: &ModelConfigRow,
    make_default: bool,
) -> AppResult<()> {
    let tx = conn.transaction()?;
    let exists = tx
        .query_row(
            "SELECT 1 FROM model_configs WHERE id = ?1",
            [&row.id],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if !exists {
        return Err(AppError::NotFound(format!("模型配置 {} 不存在", row.id)));
    }
    let extra_params =
        serde_json::to_string(&row.extra_params).unwrap_or_else(|_| "[]".to_string());
    let custom_headers =
        serde_json::to_string(&row.custom_headers).unwrap_or_else(|_| "[]".to_string());
    let models = serde_json::to_string(&row.models).unwrap_or_else(|_| "[]".to_string());
    let model_settings =
        serde_json::to_string(&row.model_settings).unwrap_or_else(|_| "{}".to_string());
    // 推理两列的 SET 已移除；列仍在表内，旧值原样保留，不再随保存刷新。
    tx.execute(
        "UPDATE model_configs \
         SET name = ?2, base_url = ?3, model = ?4, secret_ref = COALESCE(?5, secret_ref), \
             temperature = ?6, max_tokens = ?7, updated_at = ?8, context_window = ?9, \
             extra_params = ?10, models = ?11, model_settings = ?12, api_format = ?13, \
             preset_id = ?14, custom_headers = ?15 \
         WHERE id = ?1",
        params![
            row.id,
            row.name,
            row.base_url,
            row.model,
            row.secret_ref,
            row.temperature,
            row.max_tokens,
            row.updated_at,
            row.context_window,
            extra_params,
            models,
            model_settings,
            row.api_format,
            row.preset_id,
            custom_headers
        ],
    )?;
    if make_default {
        clear_default_flag(&tx)?;
        tx.execute(
            "UPDATE model_configs SET is_default = 1 WHERE id = ?1",
            [&row.id],
        )?;
    }
    tx.commit()?;
    Ok(())
}

pub fn set_default_model_config(conn: &mut Connection, config_id: &str) -> AppResult<()> {
    let tx = conn.transaction()?;
    let exists = tx
        .query_row(
            "SELECT 1 FROM model_configs WHERE id = ?1",
            [config_id],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if !exists {
        return Err(AppError::NotFound(format!("模型配置 {config_id} 不存在")));
    }
    clear_default_flag(&tx)?;
    tx.execute(
        "UPDATE model_configs SET is_default = 1, updated_at = ?2 WHERE id = ?1",
        params![config_id, crate::session::now_millis()],
    )?;
    tx.commit()?;
    Ok(())
}

/// 删除配置，返回其 `secret_ref`，供调用方清理钥匙串条目。
/// 若删除的是默认项，剩余配置中最新的一条自动成为默认。
pub fn delete_model_config_row(
    conn: &mut Connection,
    config_id: &str,
) -> AppResult<Option<String>> {
    let tx = conn.transaction()?;
    let row = tx
        .query_row(
            "SELECT secret_ref, is_default FROM model_configs WHERE id = ?1",
            [config_id],
            |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, i64>(1)? != 0)),
        )
        .optional()?;
    let Some((secret_ref, was_default)) = row else {
        return Err(AppError::NotFound(format!("模型配置 {config_id} 不存在")));
    };
    tx.execute("DELETE FROM model_configs WHERE id = ?1", [config_id])?;
    if was_default {
        let fallback_id = tx
            .query_row(
                "SELECT id FROM model_configs ORDER BY updated_at DESC, created_at DESC LIMIT 1",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        if let Some(fallback_id) = fallback_id {
            tx.execute(
                "UPDATE model_configs SET is_default = 1, updated_at = ?2 WHERE id = ?1",
                params![fallback_id, crate::session::now_millis()],
            )?;
        }
    }
    tx.commit()?;
    Ok(secret_ref)
}

fn clear_default_flag(tx: &Transaction<'_>) -> AppResult<()> {
    tx.execute(
        "UPDATE model_configs SET is_default = 0 WHERE is_default = 1",
        [],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::db::Database;
    use crate::store::migration;

    fn setup() -> Database {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| {
                migration::run_migrations(conn)?;
                Ok(())
            })
            .expect("迁移失败");
        database
    }

    fn sample_row(id: &str, updated_at: i64) -> ModelConfigRow {
        ModelConfigRow {
            id: id.to_string(),
            name: format!("配置-{id}"),
            base_url: "https://api.example.com/v1".into(),
            model: "test-model".into(),
            models: vec!["test-model".into()],
            secret_ref: Some(format!("model_config:{id}")),
            temperature: 0.7,
            max_tokens: None,
            is_default: false,
            context_window: DEFAULT_CONTEXT_WINDOW,
            api_format: "chat".into(),
            model_settings: BTreeMap::new(),
            preset_id: None,
            custom_headers: vec![],
            extra_params: vec![],
            created_at: updated_at,
            updated_at,
        }
    }

    #[test]
    fn default_config_is_unique_and_delete_reassigns() {
        let database = setup();
        database
            .with_conn(|conn| {
                insert_model_config(conn, &sample_row("a", 1), true)?;
                insert_model_config(conn, &sample_row("b", 2), false)?;
                let default_row = find_default_model_config_row(conn)?.expect("应有默认配置");
                assert_eq!(default_row.id, "a");

                set_default_model_config(conn, "b")?;
                let default_row = find_default_model_config_row(conn)?.expect("应有默认配置");
                assert_eq!(default_row.id, "b");
                let default_count: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM model_configs WHERE is_default = 1",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(default_count, 1);

                let secret_ref = delete_model_config_row(conn, "b")?.expect("应返回 secret_ref");
                assert_eq!(secret_ref, "model_config:b");
                let fallback = find_default_model_config_row(conn)?.expect("应重新指定默认项");
                assert_eq!(fallback.id, "a");
                Ok(())
            })
            .expect("默认项事务失败");
    }

    #[test]
    fn persists_extra_params() {
        let database = setup();
        database
            .with_conn(|conn| {
                let mut row = sample_row("a", 1);
                row.extra_params = vec![ModelConfigExtraParam {
                    key: "custom_field".into(),
                    value_type: "json".into(),
                    value: r#"{"nested":true}"#.into(),
                }];
                insert_model_config(conn, &row, true)?;

                let stored = find_model_config_row(conn, "a")?.expect("配置应存在");
                assert_eq!(stored.extra_params[0].key, "custom_field");
                assert_eq!(stored.extra_params[0].value, r#"{"nested":true}"#);
                Ok(())
            })
            .expect("保存附加参数失败");
    }

    #[test]
    fn persists_multiple_models_and_primary_model() {
        let database = setup();
        database
            .with_conn(|conn| {
                let mut row = sample_row("a", 1);
                row.models = vec!["test-model".into(), "test-reasoner".into()];
                insert_model_config(conn, &row, true)?;

                let stored = find_model_config_row(conn, "a")?.expect("配置应存在");
                assert_eq!(stored.models, vec!["test-model", "test-reasoner"]);
                assert_eq!(stored.model, "test-model");
                Ok(())
            })
            .expect("多模型保存失败");
    }

    #[test]
    fn update_keeps_existing_secret_ref_when_none() {
        let database = setup();
        database
            .with_conn(|conn| {
                insert_model_config(conn, &sample_row("a", 1), true)?;
                let mut row = sample_row("a", 2);
                row.secret_ref = None;
                row.name = "改名".into();
                update_model_config(conn, &row, false)?;
                let stored = find_model_config_row(conn, "a")?.expect("配置应存在");
                assert_eq!(stored.name, "改名");
                assert_eq!(stored.secret_ref.as_deref(), Some("model_config:a"));
                assert!(stored.is_default);
                Ok(())
            })
            .expect("更新配置失败");
    }
}
