//! 模型元信息缓存仓储：5 层决策里「软件缓存」这一层的读写。
//!
//! 表结构见 `migrations/0014_model_metadata_cache.sql`。这里只做纯粹的读写，
//! 不做任何优先级判断——合并顺序由 `llm::model_metadata` 负责。

use rusqlite::{Connection, OptionalExtension, params};

use crate::error::AppResult;

/// 一条缓存记录。字段与表列一一对应。
#[derive(Debug, Clone, PartialEq)]
pub struct CachedModelMetadata {
    /// 归一化后的模型名，主键。
    pub model_key: String,
    pub context_window: Option<i64>,
    pub max_output_tokens: Option<i64>,
    /// 输入模态；空数组等价于「只有文本」。
    pub input_types: Vec<String>,
    /// 该来源是否明确声明支持思考；`None` 表示它不表态。
    pub supports_reasoning: Option<bool>,
    /// 探测到的推理参数方言（`openai` / `deepseek` / …）；`None` 表示没探到。
    pub reasoning_dialect: Option<String>,
    /// 最初来源：`gateway` / `huggingFace`。
    pub source: String,
    pub fetched_at: i64,
}

/// 输入模态在库里以 JSON 数组保存；解析失败时退回空数组而不是报错——
/// 缓存只是加速手段，坏一条记录不该让整次解析失败。
fn decode_input_types(raw: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(raw).unwrap_or_default()
}

fn encode_input_types(types: &[String]) -> String {
    serde_json::to_string(types).unwrap_or_else(|_| "[]".to_string())
}

const CACHE_COLUMNS: &str = "model_key, context_window, max_output_tokens, input_types, \
                             supports_reasoning, source, fetched_at, reasoning_dialect";

/// 按归一化模型名读取缓存。
pub fn find_cached_model_metadata(
    conn: &Connection,
    model_key: &str,
) -> AppResult<Option<CachedModelMetadata>> {
    let sql = format!("SELECT {CACHE_COLUMNS} FROM model_metadata_cache WHERE model_key = ?1");
    let entry = conn
        .query_row(&sql, params![model_key], |row| {
            let raw_input_types: String = row.get(3)?;
            Ok(CachedModelMetadata {
                model_key: row.get(0)?,
                context_window: row.get(1)?,
                max_output_tokens: row.get(2)?,
                input_types: decode_input_types(&raw_input_types),
                supports_reasoning: row.get::<_, Option<bool>>(4)?,
                source: row.get(5)?,
                fetched_at: row.get(6)?,
                // 0016 之前写入的缓存行没有这一列值，读出来是 NULL。
                reasoning_dialect: row.get(7)?,
            })
        })
        .optional()?;
    Ok(entry)
}

/// 写回缓存（存在则覆盖）。
///
/// 只应在结果确实来自网关或 HuggingFace 时调用——把安全值写进缓存会让下一次
/// 解析误以为「已经探测过」。
pub fn upsert_cached_model_metadata(
    conn: &Connection,
    entry: &CachedModelMetadata,
) -> AppResult<()> {
    conn.execute(
        "INSERT INTO model_metadata_cache \
         (model_key, context_window, max_output_tokens, input_types, supports_reasoning, source, fetched_at, reasoning_dialect) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
         ON CONFLICT(model_key) DO UPDATE SET \
           context_window = excluded.context_window, \
           max_output_tokens = excluded.max_output_tokens, \
           input_types = excluded.input_types, \
           supports_reasoning = excluded.supports_reasoning, \
           source = excluded.source, \
           fetched_at = excluded.fetched_at, \
           reasoning_dialect = excluded.reasoning_dialect",
        params![
            entry.model_key,
            entry.context_window,
            entry.max_output_tokens,
            encode_input_types(&entry.input_types),
            entry.supports_reasoning,
            entry.source,
            entry.fetched_at,
            entry.reasoning_dialect,
        ],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::db::Database;

    fn database() -> Database {
        let db = Database::open_in_memory().expect("应能建立内存库");
        db.with_conn(|conn| {
            crate::store::migration::run_migrations(conn)?;
            Ok(())
        })
        .expect("迁移应成功");
        db
    }

    fn entry(model_key: &str) -> CachedModelMetadata {
        CachedModelMetadata {
            model_key: model_key.to_string(),
            context_window: Some(1_048_576),
            max_output_tokens: Some(262_144),
            input_types: vec!["text".into(), "image".into()],
            supports_reasoning: Some(true),
            reasoning_dialect: Some("openai".to_string()),
            source: "huggingFace".to_string(),
            fetched_at: 1_700_000_000_000,
        }
    }

    #[test]
    fn upsert_then_read_round_trips_all_fields() {
        let db = database();
        db.with_conn(|conn| {
            upsert_cached_model_metadata(conn, &entry("deepseek-ai/deepseek-v4.1-flash-1214"))?;
            let read = find_cached_model_metadata(conn, "deepseek-ai/deepseek-v4.1-flash-1214")
                .expect("查询应成功")
                .expect("应命中缓存");
            assert_eq!(read, entry("deepseek-ai/deepseek-v4.1-flash-1214"));
            Ok(())
        })
        .expect("读写应成功");
    }

    #[test]
    fn upsert_overwrites_existing_row() {
        let db = database();
        db.with_conn(|conn| {
            upsert_cached_model_metadata(conn, &entry("m"))?;
            let mut updated = entry("m");
            updated.context_window = Some(128_000);
            updated.input_types = vec!["text".into()];
            upsert_cached_model_metadata(conn, &updated)?;

            let read = find_cached_model_metadata(conn, "m")
                .expect("查询应成功")
                .expect("应命中缓存");
            assert_eq!(read.context_window, Some(128_000));
            assert_eq!(read.input_types, vec!["text".to_string()]);
            // 主键唯一，不应产生第二行。
            let count: i64 = conn.query_row("SELECT COUNT(*) FROM model_metadata_cache", [], |r| {
                r.get(0)
            })?;
            assert_eq!(count, 1);
            Ok(())
        })
        .expect("读写应成功");
    }

    #[test]
    fn missing_key_returns_none() {
        let db = database();
        db.with_conn(|conn| {
            assert!(
                find_cached_model_metadata(conn, "nope")
                    .expect("查询应成功")
                    .is_none()
            );
            Ok(())
        })
        .expect("查询应成功");
    }

    #[test]
    fn corrupt_input_types_json_degrades_to_empty() {
        // 缓存只是加速手段：一条坏记录不该让解析失败。
        let db = database();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO model_metadata_cache \
                 (model_key, context_window, max_output_tokens, input_types, supports_reasoning, source, fetched_at) \
                 VALUES ('bad', 1, NULL, 'not-json', NULL, 'gateway', 1)",
                [],
            )?;
            let read = find_cached_model_metadata(conn, "bad")
                .expect("查询应成功")
                .expect("应命中缓存");
            assert!(read.input_types.is_empty());
            Ok(())
        })
        .expect("读写应成功");
    }
}
