//! 记忆仓储：只做 SQL 与行映射，不调用向量模型、不写业务规则。

use rusqlite::{Connection, OptionalExtension, Row, params};

use crate::error::{AppError, AppResult};
use crate::memory::models::MemoryStats;

#[derive(Debug, Clone)]
pub struct MemoryRow {
    pub id: String,
    pub content: String,
    pub category: String,
    pub source: String,
    pub source_conversation_id: Option<String>,
    /// 由 `LEFT JOIN conversations` 得到的会话标题，不落库。
    pub source_conversation_title: Option<String>,
    pub source_node_id: Option<String>,
    pub source_excerpt: Option<String>,
    pub status: String,
    pub hash: String,
    pub embedding: Vec<u8>,
    pub embedding_model: String,
    pub embedding_dim: i64,
    pub metadata_json: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
pub struct MemoryEvidenceRow {
    pub id: String,
    pub dir: String,
    pub prompt_hash: String,
    pub prompt_excerpt: String,
    pub files_json: String,
    pub status: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
pub struct MemoryEvidenceLinkRow {
    pub memory_id: String,
    pub evidence_id: String,
    pub used_files_json: String,
    pub created_at: i64,
}

#[derive(Debug, Clone)]
pub struct MemoryHistoryRow {
    pub id: String,
    pub memory_id: String,
    pub event: String,
    pub old_content: Option<String>,
    pub new_content: Option<String>,
    pub source: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone)]
pub struct MemoryCleanupRow {
    pub id: String,
    pub evidence_id: String,
    pub status: String,
    pub created_at: i64,
    pub resolved_at: Option<i64>,
}

const MEMORY_SELECT: &str = "\
SELECT m.id, m.content, m.category, m.source, m.source_conversation_id, c.title, \
       m.source_node_id, m.source_excerpt, m.status, m.hash, m.embedding, \
       m.embedding_model, m.embedding_dim, m.metadata_json, m.created_at, m.updated_at \
FROM memories m LEFT JOIN conversations c ON c.id = m.source_conversation_id";

const MEMORY_FILTER: &str = "\
 WHERE (?1 IS NULL OR m.content LIKE ?2 ESCAPE '\\' OR COALESCE(m.source_excerpt, '') LIKE ?2 ESCAPE '\\') \
   AND (?3 IS NULL OR m.category = ?3) \
   AND (?4 IS NULL OR m.source = ?4) \
   AND (?5 IS NULL OR m.status = ?5) \
   AND (?6 IS NULL OR m.updated_at >= ?6) \
   AND (?7 IS NULL OR m.updated_at <= ?7)";

const EVIDENCE_SELECT: &str = "\
SELECT id, dir, prompt_hash, prompt_excerpt, files_json, status, created_at, updated_at \
FROM memory_evidence";

const HISTORY_SELECT: &str = "\
SELECT id, memory_id, event, old_content, new_content, source, created_at \
FROM memory_history";

const CLEANUP_SELECT: &str =
    "SELECT id, evidence_id, status, created_at, resolved_at FROM memory_evidence_cleanup";

/// 转义 LIKE 通配符，避免用户输入的 `%`、`_` 被当作模式匹配。
fn escape_like(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '\\' | '%' | '_' => {
                escaped.push('\\');
                escaped.push(ch);
            }
            _ => escaped.push(ch),
        }
    }
    escaped
}

fn map_memory_row(row: &Row<'_>) -> rusqlite::Result<MemoryRow> {
    Ok(MemoryRow {
        id: row.get(0)?,
        content: row.get(1)?,
        category: row.get(2)?,
        source: row.get(3)?,
        source_conversation_id: row.get(4)?,
        source_conversation_title: row.get(5)?,
        source_node_id: row.get(6)?,
        source_excerpt: row.get(7)?,
        status: row.get(8)?,
        hash: row.get(9)?,
        embedding: row.get(10)?,
        embedding_model: row.get(11)?,
        embedding_dim: row.get(12)?,
        metadata_json: row.get(13)?,
        created_at: row.get(14)?,
        updated_at: row.get(15)?,
    })
}

fn map_evidence_row(row: &Row<'_>) -> rusqlite::Result<MemoryEvidenceRow> {
    Ok(MemoryEvidenceRow {
        id: row.get(0)?,
        dir: row.get(1)?,
        prompt_hash: row.get(2)?,
        prompt_excerpt: row.get(3)?,
        files_json: row.get(4)?,
        status: row.get(5)?,
        created_at: row.get(6)?,
        updated_at: row.get(7)?,
    })
}

fn map_history_row(row: &Row<'_>) -> rusqlite::Result<MemoryHistoryRow> {
    Ok(MemoryHistoryRow {
        id: row.get(0)?,
        memory_id: row.get(1)?,
        event: row.get(2)?,
        old_content: row.get(3)?,
        new_content: row.get(4)?,
        source: row.get(5)?,
        created_at: row.get(6)?,
    })
}

fn map_cleanup_row(row: &Row<'_>) -> rusqlite::Result<MemoryCleanupRow> {
    Ok(MemoryCleanupRow {
        id: row.get(0)?,
        evidence_id: row.get(1)?,
        status: row.get(2)?,
        created_at: row.get(3)?,
        resolved_at: row.get(4)?,
    })
}

pub fn insert_memory_row(conn: &Connection, row: &MemoryRow) -> AppResult<()> {
    conn.execute(
        "INSERT INTO memories \
         (id, content, category, source, source_conversation_id, source_node_id, source_excerpt, \
          status, hash, embedding, embedding_model, embedding_dim, metadata_json, created_at, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
        params![
            row.id,
            row.content,
            row.category,
            row.source,
            row.source_conversation_id,
            row.source_node_id,
            row.source_excerpt,
            row.status,
            row.hash,
            row.embedding,
            row.embedding_model,
            row.embedding_dim,
            row.metadata_json,
            row.created_at,
            row.updated_at
        ],
    )?;
    Ok(())
}

pub fn find_memory_row(conn: &Connection, id: &str) -> AppResult<Option<MemoryRow>> {
    let sql = format!("{MEMORY_SELECT} WHERE m.id = ?1");
    Ok(conn.query_row(&sql, [id], map_memory_row).optional()?)
}

pub fn find_memory_row_by_hash(conn: &Connection, hash: &str) -> AppResult<Option<MemoryRow>> {
    let sql = format!("{MEMORY_SELECT} WHERE m.hash = ?1");
    Ok(conn.query_row(&sql, [hash], map_memory_row).optional()?)
}

pub fn list_memory_rows(
    conn: &Connection,
    query: Option<&str>,
    category: Option<&str>,
    source: Option<&str>,
    status: Option<&str>,
    updated_after: Option<i64>,
    updated_before: Option<i64>,
    limit: i64,
    offset: i64,
) -> AppResult<(Vec<MemoryRow>, i64)> {
    let pattern = query
        .map(|value| format!("%{}%", escape_like(value)))
        .unwrap_or_default();

    let total: i64 = conn.query_row(
        &format!("SELECT COUNT(*) FROM memories m {MEMORY_FILTER}"),
        params![
            query,
            pattern,
            category,
            source,
            status,
            updated_after,
            updated_before
        ],
        |row| row.get(0),
    )?;

    let sql = format!(
        "{MEMORY_SELECT} {MEMORY_FILTER} ORDER BY m.updated_at DESC, m.id ASC LIMIT ?8 OFFSET ?9"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(
        params![
            query,
            pattern,
            category,
            source,
            status,
            updated_after,
            updated_before,
            limit,
            offset
        ],
        map_memory_row,
    )?;
    let mut memories = Vec::new();
    for row in rows {
        memories.push(row?);
    }
    Ok((memories, total))
}

pub fn list_memory_rows_for_search(
    conn: &Connection,
    include_archived: bool,
) -> AppResult<Vec<MemoryRow>> {
    let sql = format!(
        "{MEMORY_SELECT} WHERE (?1 = 1 OR m.status = 'active') ORDER BY m.updated_at DESC, m.id ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(
        params![if include_archived { 1_i64 } else { 0_i64 }],
        map_memory_row,
    )?;
    let mut memories = Vec::new();
    for row in rows {
        memories.push(row?);
    }
    Ok(memories)
}

pub fn update_memory_content_row(
    conn: &Connection,
    id: &str,
    content: &str,
    hash: &str,
    embedding: &[u8],
    embedding_model: &str,
    embedding_dim: i64,
    category: Option<&str>,
    updated_at: i64,
) -> AppResult<()> {
    let affected = conn.execute(
        "UPDATE memories \
         SET content = ?2, hash = ?3, embedding = ?4, embedding_model = ?5, embedding_dim = ?6, \
             category = COALESCE(?7, category), updated_at = ?8 \
         WHERE id = ?1",
        params![
            id,
            content,
            hash,
            embedding,
            embedding_model,
            embedding_dim,
            category,
            updated_at
        ],
    )?;
    ensure_memory_affected(affected, id)
}

pub fn update_memory_status_row(
    conn: &Connection,
    id: &str,
    status: &str,
    updated_at: i64,
) -> AppResult<()> {
    let affected = conn.execute(
        "UPDATE memories SET status = ?2, updated_at = ?3 WHERE id = ?1",
        params![id, status, updated_at],
    )?;
    ensure_memory_affected(affected, id)
}

/// 统计总记忆数与使用其他词嵌入模型生成的记忆条数，用于提醒用户重建向量索引。
pub fn count_memories_embedding_mismatch(
    conn: &Connection,
    active_model_id: &str,
) -> AppResult<(i64, i64)> {
    let (total, mismatched) = conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(CASE WHEN embedding_model != ?1 THEN 1 ELSE 0 END), 0) \
         FROM memories",
        [active_model_id],
        |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
    )?;
    Ok((total, mismatched))
}

/// 拉取待重建向量的 `(id, content)`；传入 `exclude_model_id` 时仅返回由其他模型生成的记忆。
pub fn list_memories_for_reindex(
    conn: &Connection,
    exclude_model_id: Option<&str>,
) -> AppResult<Vec<(String, String)>> {
    let mut rows_out = Vec::new();
    match exclude_model_id {
        Some(model_id) => {
            let mut stmt = conn.prepare(
                "SELECT id, content FROM memories WHERE embedding_model != ?1 ORDER BY updated_at DESC, id ASC",
            )?;
            let mapped = stmt.query_map([model_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            for item in mapped {
                rows_out.push(item?);
            }
        }
        None => {
            let mut stmt = conn.prepare(
                "SELECT id, content FROM memories ORDER BY updated_at DESC, id ASC",
            )?;
            let mapped = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            for item in mapped {
                rows_out.push(item?);
            }
        }
    }
    Ok(rows_out)
}

/// 仅刷新记忆的向量列（不修改内容、时间戳或历史记录）。
pub fn update_memory_embedding_row(
    conn: &Connection,
    id: &str,
    embedding: &[u8],
    embedding_model: &str,
    embedding_dim: i64,
) -> AppResult<()> {
    conn.execute(
        "UPDATE memories SET embedding = ?2, embedding_model = ?3, embedding_dim = ?4 WHERE id = ?1",
        params![id, embedding, embedding_model, embedding_dim],
    )?;
    Ok(())
}

pub fn delete_memory_row(conn: &Connection, id: &str) -> AppResult<()> {
    let affected = conn.execute("DELETE FROM memories WHERE id = ?1", [id])?;
    ensure_memory_affected(affected, id)
}

fn ensure_memory_affected(affected: usize, id: &str) -> AppResult<()> {
    if affected == 0 {
        return Err(AppError::NotFound(format!("记忆 {id} 不存在")));
    }
    Ok(())
}

pub fn insert_evidence_row(conn: &Connection, row: &MemoryEvidenceRow) -> AppResult<()> {
    conn.execute(
        "INSERT INTO memory_evidence \
         (id, dir, prompt_hash, prompt_excerpt, files_json, status, created_at, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            row.id,
            row.dir,
            row.prompt_hash,
            row.prompt_excerpt,
            row.files_json,
            row.status,
            row.created_at,
            row.updated_at
        ],
    )?;
    Ok(())
}

pub fn find_evidence_row(
    conn: &Connection,
    id: &str,
) -> AppResult<Option<MemoryEvidenceRow>> {
    let sql = format!("{EVIDENCE_SELECT} WHERE id = ?1");
    Ok(conn.query_row(&sql, [id], map_evidence_row).optional()?)
}

pub fn list_active_evidence_by_prompt_hash(
    conn: &Connection,
    prompt_hash: &str,
) -> AppResult<Vec<MemoryEvidenceRow>> {
    let sql = format!(
        "{EVIDENCE_SELECT} WHERE prompt_hash = ?1 AND status = 'active' \
         ORDER BY updated_at DESC, id ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([prompt_hash], map_evidence_row)?;
    let mut evidences = Vec::new();
    for row in rows {
        evidences.push(row?);
    }
    Ok(evidences)
}

/// 证据检索：匹配提示词摘要或文件名列表，包含活跃与归档，按更新时间降序。
pub fn search_evidence_rows(
    conn: &Connection,
    query: &str,
    limit: i64,
) -> AppResult<Vec<MemoryEvidenceRow>> {
    let pattern = format!("%{}%", escape_like(query));
    let sql = format!(
        "{EVIDENCE_SELECT} WHERE prompt_excerpt LIKE ?1 ESCAPE '\\' OR files_json LIKE ?1 ESCAPE '\\' \
         ORDER BY updated_at DESC, id ASC LIMIT ?2"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![pattern, limit], map_evidence_row)?;
    let mut evidences = Vec::new();
    for row in rows {
        evidences.push(row?);
    }
    Ok(evidences)
}

pub fn update_evidence_status_row(
    conn: &Connection,
    id: &str,
    status: &str,
    updated_at: i64,
) -> AppResult<()> {
    let affected = conn.execute(
        "UPDATE memory_evidence SET status = ?2, updated_at = ?3 WHERE id = ?1",
        params![id, status, updated_at],
    )?;
    ensure_evidence_affected(affected, id)
}

pub fn delete_evidence_row(conn: &Connection, id: &str) -> AppResult<()> {
    let affected = conn.execute("DELETE FROM memory_evidence WHERE id = ?1", [id])?;
    ensure_evidence_affected(affected, id)
}

fn ensure_evidence_affected(affected: usize, id: &str) -> AppResult<()> {
    if affected == 0 {
        return Err(AppError::NotFound(format!("证据记录 {id} 不存在")));
    }
    Ok(())
}

/// 写入记忆与证据记录的关联。
///
/// 同一对 `(memory_id, evidence_id)` 再次关联时合并文件集合而不是忽略：
/// 同一条记忆第二次从同一提示词提取、多引用了一个附件时，详情页应显示并集。
pub fn insert_evidence_link_row(conn: &Connection, row: &MemoryEvidenceLinkRow) -> AppResult<()> {
    let existing: Option<String> = conn
        .query_row(
            "SELECT used_files_json FROM memory_evidence_link \
             WHERE memory_id = ?1 AND evidence_id = ?2",
            params![row.memory_id, row.evidence_id],
            |row| row.get(0),
        )
        .optional()?;

    let used_files_json = match existing {
        Some(previous) => merge_file_names(&previous, &row.used_files_json),
        None => row.used_files_json.clone(),
    };

    conn.execute(
        "INSERT INTO memory_evidence_link \
         (memory_id, evidence_id, used_files_json, created_at) VALUES (?1, ?2, ?3, ?4) \
         ON CONFLICT(memory_id, evidence_id) DO UPDATE SET \
             used_files_json = excluded.used_files_json",
        params![
            row.memory_id,
            row.evidence_id,
            used_files_json,
            row.created_at
        ],
    )?;
    Ok(())
}

/// 合并两份 `used_files_json`：保持前一份顺序，追加新出现且非空的名字。
fn merge_file_names(previous_json: &str, next_json: &str) -> String {
    let mut merged = crate::memory::evidence::parse_used_files(previous_json);
    for name in crate::memory::evidence::parse_used_files(next_json) {
        if !name.trim().is_empty() && !merged.iter().any(|existing| existing == &name) {
            merged.push(name);
        }
    }
    serde_json::to_string(&merged).unwrap_or_else(|_| "[]".to_string())
}

pub fn delete_evidence_links_for_memory(conn: &Connection, memory_id: &str) -> AppResult<()> {
    conn.execute(
        "DELETE FROM memory_evidence_link WHERE memory_id = ?1",
        [memory_id],
    )?;
    Ok(())
}

pub fn list_evidence_links_for_memory(
    conn: &Connection,
    memory_id: &str,
) -> AppResult<Vec<MemoryEvidenceLinkRow>> {
    let mut stmt = conn.prepare(
        "SELECT memory_id, evidence_id, used_files_json, created_at \
         FROM memory_evidence_link WHERE memory_id = ?1 ORDER BY created_at ASC, evidence_id ASC",
    )?;
    let rows = stmt.query_map([memory_id], |row| {
        Ok(MemoryEvidenceLinkRow {
            memory_id: row.get(0)?,
            evidence_id: row.get(1)?,
            used_files_json: row.get(2)?,
            created_at: row.get(3)?,
        })
    })?;
    let mut links = Vec::new();
    for row in rows {
        links.push(row?);
    }
    Ok(links)
}

pub fn list_evidence_with_links_for_memory(
    conn: &Connection,
    memory_id: &str,
) -> AppResult<Vec<(MemoryEvidenceRow, String)>> {
    let mut stmt = conn.prepare(
        "SELECT e.id, e.dir, e.prompt_hash, e.prompt_excerpt, e.files_json, e.status, \
                e.created_at, e.updated_at, l.used_files_json \
         FROM memory_evidence e JOIN memory_evidence_link l ON l.evidence_id = e.id \
         WHERE l.memory_id = ?1 ORDER BY e.created_at ASC, e.id ASC",
    )?;
    let rows = stmt.query_map([memory_id], |row| {
        Ok((map_evidence_row(row)?, row.get::<_, String>(8)?))
    })?;
    let mut evidences = Vec::new();
    for row in rows {
        evidences.push(row?);
    }
    Ok(evidences)
}

pub fn count_memories_for_evidence(conn: &Connection, evidence_id: &str) -> AppResult<i64> {
    Ok(conn.query_row(
        "SELECT COUNT(*) FROM memory_evidence_link WHERE evidence_id = ?1",
        [evidence_id],
        |row| row.get(0),
    )?)
}

pub fn insert_history_row(conn: &Connection, row: &MemoryHistoryRow) -> AppResult<()> {
    conn.execute(
        "INSERT INTO memory_history \
         (id, memory_id, event, old_content, new_content, source, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            row.id,
            row.memory_id,
            row.event,
            row.old_content,
            row.new_content,
            row.source,
            row.created_at
        ],
    )?;
    Ok(())
}

pub fn list_history_rows(
    conn: &Connection,
    memory_id: &str,
) -> AppResult<Vec<MemoryHistoryRow>> {
    let sql = format!(
        "{HISTORY_SELECT} WHERE memory_id = ?1 ORDER BY created_at ASC, id ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([memory_id], map_history_row)?;
    let mut history = Vec::new();
    for row in rows {
        history.push(row?);
    }
    Ok(history)
}

/// `evidence_id` 上有唯一约束，重复插入同一证据的清理项时保持原行不变。
pub fn insert_cleanup_row(conn: &Connection, row: &MemoryCleanupRow) -> AppResult<()> {
    conn.execute(
        "INSERT OR IGNORE INTO memory_evidence_cleanup \
         (id, evidence_id, status, created_at, resolved_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            row.id,
            row.evidence_id,
            row.status,
            row.created_at,
            row.resolved_at
        ],
    )?;
    Ok(())
}

pub fn list_pending_cleanup_rows(conn: &Connection) -> AppResult<Vec<MemoryCleanupRow>> {
    let sql = format!(
        "{CLEANUP_SELECT} WHERE status = 'pending' ORDER BY created_at ASC, id ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], map_cleanup_row)?;
    let mut cleanups = Vec::new();
    for row in rows {
        cleanups.push(row?);
    }
    Ok(cleanups)
}

pub fn find_cleanup_row(
    conn: &Connection,
    id: &str,
) -> AppResult<Option<MemoryCleanupRow>> {
    let sql = format!("{CLEANUP_SELECT} WHERE id = ?1");
    Ok(conn.query_row(&sql, [id], map_cleanup_row).optional()?)
}

pub fn resolve_cleanup_row(
    conn: &Connection,
    id: &str,
    status: &str,
    resolved_at: i64,
) -> AppResult<()> {
    let affected = conn.execute(
        "UPDATE memory_evidence_cleanup SET status = ?2, resolved_at = ?3 WHERE id = ?1",
        params![id, status, resolved_at],
    )?;
    if affected == 0 {
        return Err(AppError::NotFound(format!("证据清理项 {id} 不存在")));
    }
    Ok(())
}

pub fn read_memory_stats(conn: &Connection, week_start: i64) -> AppResult<MemoryStats> {
    let (total, active, archived, added_this_week, last_updated_at) = conn.query_row(
        "SELECT COUNT(*), \
                COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0), \
                COALESCE(SUM(CASE WHEN status = 'archived' THEN 1 ELSE 0 END), 0), \
                COALESCE(SUM(CASE WHEN created_at >= ?1 THEN 1 ELSE 0 END), 0), \
                MAX(updated_at) \
         FROM memories",
        [week_start],
        |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, Option<i64>>(4)?,
            ))
        },
    )?;
    Ok(MemoryStats {
        total,
        active,
        archived,
        added_this_week,
        last_updated_at,
    })
}

pub fn get_app_setting(conn: &Connection, key: &str) -> AppResult<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT value FROM app_settings WHERE key = ?1",
            [key],
            |row| row.get::<_, String>(0),
        )
        .optional()?)
}

pub fn set_app_setting(
    conn: &Connection,
    key: &str,
    value: &str,
    updated_at: i64,
) -> AppResult<()> {
    conn.execute(
        "INSERT INTO app_settings (key, value, updated_at) VALUES (?1, ?2, ?3) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params![key, value, updated_at],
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

    fn sample_memory(id: &str, content: &str, hash: &str) -> MemoryRow {
        MemoryRow {
            id: id.to_string(),
            content: content.to_string(),
            category: "fact".into(),
            source: "dialog".into(),
            source_conversation_id: None,
            source_conversation_title: None,
            source_node_id: None,
            source_excerpt: None,
            status: "active".into(),
            hash: hash.to_string(),
            embedding: vec![0, 1, 2, 3],
            embedding_model: "test-model".to_string(),
            embedding_dim: 4,
            metadata_json: "{}".to_string(),
            created_at: 100,
            updated_at: 100,
        }
    }

    fn sample_evidence(id: &str, prompt_hash: &str) -> MemoryEvidenceRow {
        MemoryEvidenceRow {
            id: id.to_string(),
            dir: format!("memory_records/{id}"),
            prompt_hash: prompt_hash.to_string(),
            prompt_excerpt: "用户说他对花生过敏".to_string(),
            files_json: "[]".to_string(),
            status: "active".to_string(),
            created_at: 100,
            updated_at: 100,
        }
    }

    fn sample_history(id: &str, memory_id: &str, event: &str) -> MemoryHistoryRow {
        MemoryHistoryRow {
            id: id.to_string(),
            memory_id: memory_id.to_string(),
            event: event.to_string(),
            old_content: None,
            new_content: Some("用户对花生过敏".to_string()),
            source: Some("dialog".to_string()),
            created_at: 100,
        }
    }

    fn sample_cleanup(id: &str, evidence_id: &str) -> MemoryCleanupRow {
        MemoryCleanupRow {
            id: id.to_string(),
            evidence_id: evidence_id.to_string(),
            status: "pending".to_string(),
            created_at: 100,
            resolved_at: None,
        }
    }

    #[test]
    fn insert_and_find_memory_includes_conversation_title() {
        let database = setup();
        database
            .with_conn(|conn| {
                conn.execute(
                    "INSERT INTO conversations \
                        (id, title, is_pinned, created_at, updated_at, last_message_at) \
                     VALUES ('c1', '过敏记录', 0, 1, 1, 1)",
                    [],
                )?;

                let mut with_conversation = sample_memory("m1", "用户对花生过敏", "hash-1");
                with_conversation.source_conversation_id = Some("c1".into());
                insert_memory_row(conn, &with_conversation)?;
                insert_memory_row(conn, &sample_memory("m2", "用户喜欢简洁回答", "hash-2"))?;

                let found = find_memory_row(conn, "m1")?.expect("记忆应存在");
                assert_eq!(found.content, "用户对花生过敏");
                assert_eq!(found.category, "fact");
                assert_eq!(found.source, "dialog");
                assert_eq!(found.source_conversation_title.as_deref(), Some("过敏记录"));
                assert_eq!(found.embedding, vec![0, 1, 2, 3]);
                assert_eq!(found.embedding_dim, 4);

                let without_title = find_memory_row(conn, "m2")?.expect("记忆应存在");
                assert!(without_title.source_conversation_id.is_none());
                assert!(without_title.source_conversation_title.is_none());

                assert!(find_memory_row(conn, "missing")?.is_none());
                Ok(())
            })
            .expect("记忆插入与查找失败");
    }

    #[test]
    fn find_memory_by_hash_returns_single_row() {
        let database = setup();
        database
            .with_conn(|conn| {
                insert_memory_row(conn, &sample_memory("m1", "用户对花生过敏", "hash-1"))?;
                let found = find_memory_row_by_hash(conn, "hash-1")?.expect("记忆应存在");
                assert_eq!(found.id, "m1");
                assert!(find_memory_row_by_hash(conn, "missing")?.is_none());
                Ok(())
            })
            .expect("按哈希查找失败");
    }

    #[test]
    fn list_filters_by_query_category_source_status_and_time() {
        let database = setup();
        database
            .with_conn(|conn| {
                let mut archived = sample_memory("m3", "用户曾住在上海", "hash-3");
                archived.status = "archived".into();
                archived.source = "manual".into();
                archived.category = "profile".into();
                archived.created_at = 50;
                archived.updated_at = 50;
                insert_memory_row(conn, &archived)?;

                let mut newer = sample_memory("m1", "用户对花生过敏", "hash-1");
                newer.updated_at = 300;
                insert_memory_row(conn, &newer)?;

                let mut older = sample_memory("m2", "用户喜欢简洁回答", "hash-2");
                older.source_excerpt = Some("偏好简洁".into());
                older.updated_at = 200;
                insert_memory_row(conn, &older)?;

                let (all, total) = list_memory_rows(conn, None, None, None, None, None, None, 10, 0)?;
                assert_eq!(total, 3);
                assert_eq!(
                    all.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
                    ["m1", "m2", "m3"]
                );

                let (by_query, total) =
                    list_memory_rows(conn, Some("过敏"), None, None, None, None, None, 10, 0)?;
                assert_eq!(total, 1);
                assert_eq!(by_query[0].id, "m1");

                let (by_excerpt, total) = list_memory_rows(
                    conn,
                    Some("偏好简洁"),
                    None,
                    None,
                    None,
                    None,
                    None,
                    10,
                    0,
                )?;
                assert_eq!(total, 1);
                assert_eq!(by_excerpt[0].id, "m2");

                let (by_category, total) = list_memory_rows(
                    conn,
                    None,
                    Some("profile"),
                    None,
                    None,
                    None,
                    None,
                    10,
                    0,
                )?;
                assert_eq!(total, 1);
                assert_eq!(by_category[0].id, "m3");

                let (by_source, total) = list_memory_rows(
                    conn,
                    None,
                    None,
                    Some("manual"),
                    None,
                    None,
                    None,
                    10,
                    0,
                )?;
                assert_eq!(total, 1);
                assert_eq!(by_source[0].id, "m3");

                let (by_status, total) = list_memory_rows(
                    conn,
                    None,
                    None,
                    None,
                    Some("archived"),
                    None,
                    None,
                    10,
                    0,
                )?;
                assert_eq!(total, 1);
                assert_eq!(by_status[0].id, "m3");

                let (by_time, total) =
                    list_memory_rows(conn, None, None, None, None, Some(150), Some(250), 10, 0)?;
                assert_eq!(total, 1);
                assert_eq!(by_time[0].id, "m2");

                // 分页只影响返回行，不影响总数。
                let (page, total) =
                    list_memory_rows(conn, None, None, None, None, None, None, 1, 1)?;
                assert_eq!(total, 3);
                assert_eq!(page.len(), 1);
                assert_eq!(page[0].id, "m2");
                Ok(())
            })
            .expect("记忆列表筛选失败");
    }

    #[test]
    fn like_queries_treat_wildcards_literally() {
        let database = setup();
        database
            .with_conn(|conn| {
                insert_memory_row(conn, &sample_memory("m1", "完成度 100% 的报表", "hash-1"))?;
                insert_memory_row(conn, &sample_memory("m2", "目录 a_b 下的文件", "hash-2"))?;
                insert_memory_row(conn, &sample_memory("m3", "用户对花生过敏", "hash-3"))?;

                assert_eq!(escape_like("a_b%\\"), "a\\_b\\%\\\\");

                let (percent, total) =
                    list_memory_rows(conn, Some("%"), None, None, None, None, None, 10, 0)?;
                assert_eq!(total, 1);
                assert_eq!(percent[0].id, "m1");

                let (underscore, total) =
                    list_memory_rows(conn, Some("_"), None, None, None, None, None, 10, 0)?;
                assert_eq!(total, 1);
                assert_eq!(underscore[0].id, "m2");

                let (plain, total) =
                    list_memory_rows(conn, Some("花生"), None, None, None, None, None, 10, 0)?;
                assert_eq!(total, 1);
                assert_eq!(plain[0].id, "m3");

                let mut evidence_percent = sample_evidence("e1", "prompt-1");
                evidence_percent.prompt_excerpt = "进度 100%".into();
                insert_evidence_row(conn, &evidence_percent)?;
                let mut evidence_plain = sample_evidence("e2", "prompt-2");
                evidence_plain.prompt_excerpt = "用户说他对花生过敏".into();
                insert_evidence_row(conn, &evidence_plain)?;

                let hits = search_evidence_rows(conn, "%", 10)?;
                assert_eq!(hits.len(), 1);
                assert_eq!(hits[0].id, "e1");

                let hits = search_evidence_rows(conn, "花生", 10)?;
                assert_eq!(hits.len(), 1);
                assert_eq!(hits[0].id, "e2");
                Ok(())
            })
            .expect("通配符字面量检索失败");
    }

    #[test]
    fn search_rows_include_archived_only_when_requested() {
        let database = setup();
        database
            .with_conn(|conn| {
                insert_memory_row(conn, &sample_memory("m1", "用户对花生过敏", "hash-1"))?;
                let mut archived = sample_memory("m2", "用户曾住在上海", "hash-2");
                archived.status = "archived".into();
                insert_memory_row(conn, &archived)?;

                let active_only = list_memory_rows_for_search(conn, false)?;
                assert_eq!(
                    active_only.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
                    ["m1"]
                );

                let with_archived = list_memory_rows_for_search(conn, true)?;
                assert_eq!(with_archived.len(), 2);
                Ok(())
            })
            .expect("检索行查询失败");
    }

    #[test]
    fn update_content_and_status_change_stored_values() {
        let database = setup();
        database
            .with_conn(|conn| {
                insert_memory_row(conn, &sample_memory("m1", "旧内容", "hash-old"))?;

                update_memory_content_row(
                    conn,
                    "m1",
                    "新内容",
                    "hash-new",
                    &[9, 9, 9],
                    "test-model",
                    3,
                    Some("preference"),
                    500,
                )?;
                let updated = find_memory_row(conn, "m1")?.expect("记忆应存在");
                assert_eq!(updated.content, "新内容");
                assert_eq!(updated.hash, "hash-new");
                assert_eq!(updated.embedding, vec![9, 9, 9]);
                assert_eq!(updated.embedding_dim, 3);
                assert_eq!(updated.category, "preference");
                assert_eq!(updated.updated_at, 500);

                update_memory_status_row(conn, "m1", "archived", 600)?;
                let archived = find_memory_row(conn, "m1")?.expect("记忆应存在");
                assert_eq!(archived.status, "archived");
                assert_eq!(archived.updated_at, 600);

                assert!(matches!(
                    update_memory_status_row(conn, "missing", "archived", 600),
                    Err(AppError::NotFound(_))
                ));
                Ok(())
            })
            .expect("记忆更新失败");
    }

    #[test]
    fn evidence_links_count_and_lookup() {
        let database = setup();
        database
            .with_conn(|conn| {
                insert_memory_row(conn, &sample_memory("m1", "用户对花生过敏", "hash-1"))?;
                insert_memory_row(conn, &sample_memory("m2", "用户不吃花生制品", "hash-2"))?;
                insert_evidence_row(conn, &sample_evidence("e1", "prompt-1"))?;
                let mut archived = sample_evidence("e2", "prompt-1");
                archived.status = "archived".into();
                insert_evidence_row(conn, &archived)?;

                let active = list_active_evidence_by_prompt_hash(conn, "prompt-1")?;
                assert_eq!(active.len(), 1);
                assert_eq!(active[0].id, "e1");
                assert!(list_active_evidence_by_prompt_hash(conn, "unknown")?.is_empty());

                insert_evidence_link_row(
                    conn,
                    &MemoryEvidenceLinkRow {
                        memory_id: "m1".into(),
                        evidence_id: "e1".into(),
                        used_files_json: r#"["需求.docx"]"#.into(),
                        created_at: 100,
                    },
                )?;
                insert_evidence_link_row(
                    conn,
                    &MemoryEvidenceLinkRow {
                        memory_id: "m2".into(),
                        evidence_id: "e1".into(),
                        used_files_json: "[]".into(),
                        created_at: 110,
                    },
                )?;
                // 同一对 (memory_id, evidence_id) 重复插入保持一行。
                insert_evidence_link_row(
                    conn,
                    &MemoryEvidenceLinkRow {
                        memory_id: "m1".into(),
                        evidence_id: "e1".into(),
                        used_files_json: r#"["需求.docx"]"#.into(),
                        created_at: 120,
                    },
                )?;

                assert_eq!(count_memories_for_evidence(conn, "e1")?, 2);
                assert_eq!(count_memories_for_evidence(conn, "e2")?, 0);

                let links = list_evidence_links_for_memory(conn, "m1")?;
                assert_eq!(links.len(), 1);
                assert_eq!(links[0].used_files_json, r#"["需求.docx"]"#);

                let with_links = list_evidence_with_links_for_memory(conn, "m1")?;
                assert_eq!(with_links.len(), 1);
                assert_eq!(with_links[0].0.id, "e1");
                assert_eq!(with_links[0].0.prompt_excerpt, "用户说他对花生过敏");
                assert_eq!(with_links[0].1, r#"["需求.docx"]"#);

                let found = find_evidence_row(conn, "e1")?.expect("证据应存在");
                assert_eq!(found.status, "active");
                assert!(find_evidence_row(conn, "missing")?.is_none());

                update_evidence_status_row(conn, "e1", "archived", 400)?;
                let archived_evidence = find_evidence_row(conn, "e1")?.expect("证据应存在");
                assert_eq!(archived_evidence.status, "archived");
                assert_eq!(archived_evidence.updated_at, 400);

                delete_evidence_links_for_memory(conn, "m1")?;
                assert!(list_evidence_links_for_memory(conn, "m1")?.is_empty());
                assert_eq!(count_memories_for_evidence(conn, "e1")?, 1);
                Ok(())
            })
            .expect("证据关联读写失败");
    }

    #[test]
    fn deleting_memory_cascades_links_but_keeps_history() {
        let database = setup();
        database
            .with_conn(|conn| {
                insert_memory_row(conn, &sample_memory("m1", "用户对花生过敏", "hash-1"))?;
                insert_evidence_row(conn, &sample_evidence("e1", "prompt-1"))?;
                insert_evidence_link_row(
                    conn,
                    &MemoryEvidenceLinkRow {
                        memory_id: "m1".into(),
                        evidence_id: "e1".into(),
                        used_files_json: "[]".into(),
                        created_at: 100,
                    },
                )?;
                insert_history_row(conn, &sample_history("h1", "m1", "ADD"))?;
                insert_history_row(conn, &sample_history("h2", "m1", "DELETE"))?;

                delete_memory_row(conn, "m1")?;

                assert!(find_memory_row(conn, "m1")?.is_none());
                assert_eq!(count_memories_for_evidence(conn, "e1")?, 0);
                // 证据记录本身保留，等待清理确认。
                assert!(find_evidence_row(conn, "e1")?.is_some());

                let history = list_history_rows(conn, "m1")?;
                assert_eq!(
                    history.iter().map(|row| row.event.as_str()).collect::<Vec<_>>(),
                    ["ADD", "DELETE"]
                );

                assert!(matches!(
                    delete_memory_row(conn, "m1"),
                    Err(AppError::NotFound(_))
                ));
                Ok(())
            })
            .expect("删除记忆失败");
    }

    #[test]
    fn cleanup_rows_are_idempotent_and_resolvable() {
        let database = setup();
        database
            .with_conn(|conn| {
                insert_evidence_row(conn, &sample_evidence("e1", "prompt-1"))?;
                insert_cleanup_row(conn, &sample_cleanup("cleanup-1", "e1"))?;
                // 同一 evidence_id 再次插入被忽略，原行保持不变。
                insert_cleanup_row(conn, &sample_cleanup("cleanup-2", "e1"))?;

                let pending = list_pending_cleanup_rows(conn)?;
                assert_eq!(pending.len(), 1);
                assert_eq!(pending[0].id, "cleanup-1");

                let found = find_cleanup_row(conn, "cleanup-1")?.expect("清理项应存在");
                assert_eq!(found.status, "pending");
                assert!(found.resolved_at.is_none());

                resolve_cleanup_row(conn, "cleanup-1", "deleted", 900)?;
                let resolved = find_cleanup_row(conn, "cleanup-1")?.expect("清理项应存在");
                assert_eq!(resolved.status, "deleted");
                assert_eq!(resolved.resolved_at, Some(900));
                assert!(list_pending_cleanup_rows(conn)?.is_empty());

                assert!(matches!(
                    resolve_cleanup_row(conn, "missing", "archived", 900),
                    Err(AppError::NotFound(_))
                ));
                Ok(())
            })
            .expect("证据清理项读写失败");
    }

    #[test]
    fn stats_and_app_settings_persist() {
        let database = setup();
        database
            .with_conn(|conn| {
                let empty = read_memory_stats(conn, 200)?;
                assert_eq!(empty.total, 0);
                assert_eq!(empty.active, 0);
                assert_eq!(empty.archived, 0);
                assert_eq!(empty.added_this_week, 0);
                assert!(empty.last_updated_at.is_none());

                let mut archived = sample_memory("m2", "用户曾住在上海", "hash-2");
                archived.status = "archived".into();
                archived.created_at = 50;
                archived.updated_at = 60;
                insert_memory_row(conn, &archived)?;

                let mut active = sample_memory("m1", "用户对花生过敏", "hash-1");
                active.created_at = 300;
                active.updated_at = 400;
                insert_memory_row(conn, &active)?;

                let stats = read_memory_stats(conn, 200)?;
                assert_eq!(stats.total, 2);
                assert_eq!(stats.active, 1);
                assert_eq!(stats.archived, 1);
                assert_eq!(stats.added_this_week, 1);
                assert_eq!(stats.last_updated_at, Some(400));

                assert!(get_app_setting(conn, "memory.auto_recall_enabled")?.is_none());
                set_app_setting(conn, "memory.auto_recall_enabled", "1", 10)?;
                assert_eq!(
                    get_app_setting(conn, "memory.auto_recall_enabled")?.as_deref(),
                    Some("1")
                );
                set_app_setting(conn, "memory.auto_recall_enabled", "0", 20)?;
                assert_eq!(
                    get_app_setting(conn, "memory.auto_recall_enabled")?.as_deref(),
                    Some("0")
                );
                Ok(())
            })
            .expect("统计与设置读写失败");
    }
}
