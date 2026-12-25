//! 全历史列表排序索引仓储：只存定位链接与排序元数据，不复制任何消息内容。
//!
//! 表 `history_round_links` 一行对应活跃分支上的一个用户节点；
//! 排序键固定为 `(sort_at ASC, user_node_id ASC)`，支持稳定键集分页。

use rusqlite::{Connection, Row, params};

use crate::error::AppResult;
use crate::store::models::HistoryCursor;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryRoundLink {
    pub user_node_id: String,
    pub conversation_id: String,
    pub sort_at: i64,
}

const LINK_COLUMNS: &str = "user_node_id, conversation_id, sort_at";

fn map_link(row: &Row<'_>) -> rusqlite::Result<HistoryRoundLink> {
    Ok(HistoryRoundLink {
        user_node_id: row.get(0)?,
        conversation_id: row.get(1)?,
        sort_at: row.get(2)?,
    })
}

fn query_links(
    conn: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
) -> AppResult<Vec<HistoryRoundLink>> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map(params, map_link)?;
    let mut links = Vec::new();
    for row in rows {
        links.push(row?);
    }
    Ok(links)
}

/// 插入或更新一条链接；同一用户节点最多一行。
pub fn upsert_link(conn: &Connection, link: &HistoryRoundLink) -> AppResult<()> {
    conn.execute(
        "INSERT INTO history_round_links (user_node_id, conversation_id, sort_at) \
         VALUES (?1, ?2, ?3) \
         ON CONFLICT(user_node_id) DO UPDATE SET \
             conversation_id = excluded.conversation_id, sort_at = excluded.sort_at",
        params![link.user_node_id, link.conversation_id, link.sort_at],
    )?;
    Ok(())
}

/// 删除某会话的全部链接。
pub fn delete_links_for_conversation(conn: &Connection, conversation_id: &str) -> AppResult<()> {
    conn.execute(
        "DELETE FROM history_round_links WHERE conversation_id = ?1",
        [conversation_id],
    )?;
    Ok(())
}

/// 清空全部链接（首次回填/版本升级重建使用）。
pub fn delete_all_links(conn: &Connection) -> AppResult<()> {
    conn.execute("DELETE FROM history_round_links", [])?;
    Ok(())
}

/// 用给定链接整体替换某会话的链接集合。
///
/// 调用方应保证与触发它的写操作处于同一事务内，避免失败时留下半套索引。
pub fn replace_conversation_links(
    conn: &Connection,
    conversation_id: &str,
    links: &[(String, i64)],
) -> AppResult<()> {
    delete_links_for_conversation(conn, conversation_id)?;
    let mut stmt = conn.prepare(
        "INSERT INTO history_round_links (user_node_id, conversation_id, sort_at) \
         VALUES (?1, ?2, ?3) \
         ON CONFLICT(user_node_id) DO UPDATE SET \
             conversation_id = excluded.conversation_id, sort_at = excluded.sort_at",
    )?;
    for (user_node_id, sort_at) in links {
        stmt.execute(params![user_node_id, conversation_id, sort_at])?;
    }
    Ok(())
}

pub fn list_links_for_conversation(
    conn: &Connection,
    conversation_id: &str,
) -> AppResult<Vec<HistoryRoundLink>> {
    let sql = format!(
        "SELECT {LINK_COLUMNS} FROM history_round_links \
         WHERE conversation_id = ?1 ORDER BY sort_at ASC, user_node_id ASC"
    );
    query_links(conn, &sql, [conversation_id])
}

/// 按 `(sort_at ASC, user_node_id ASC)` 返回全部链接（测试与诊断用）。
pub fn list_all_links(conn: &Connection) -> AppResult<Vec<HistoryRoundLink>> {
    let sql = format!(
        "SELECT {LINK_COLUMNS} FROM history_round_links \
         ORDER BY sort_at ASC, user_node_id ASC"
    );
    query_links(conn, &sql, [])
}

pub fn count_links(conn: &Connection) -> AppResult<i64> {
    Ok(conn.query_row("SELECT COUNT(*) FROM history_round_links", [], |row| {
        row.get(0)
    })?)
}

/// 取严格早于游标的一页链接（按倒序返回，最多 `limit` 条）。
///
/// `cursor = None` 表示从最新端开始取；调用方负责翻转成升序。
pub fn list_links_older_than(
    conn: &Connection,
    cursor: Option<&HistoryCursor>,
    limit: usize,
) -> AppResult<Vec<HistoryRoundLink>> {
    let limit = limit as i64;
    match cursor {
        None => {
            let sql = format!(
                "SELECT {LINK_COLUMNS} FROM history_round_links \
                 ORDER BY sort_at DESC, user_node_id DESC LIMIT ?1"
            );
            query_links(conn, &sql, [limit])
        }
        Some(cursor) => {
            let sql = format!(
                "SELECT {LINK_COLUMNS} FROM history_round_links \
                 WHERE sort_at < ?1 OR (sort_at = ?1 AND user_node_id < ?2) \
                 ORDER BY sort_at DESC, user_node_id DESC LIMIT ?3"
            );
            query_links(
                conn,
                &sql,
                params![cursor.sort_at, cursor.user_node_id, limit],
            )
        }
    }
}

/// 取严格晚于游标的一页链接（按升序返回，最多 `limit` 条）。
pub fn list_links_newer_than(
    conn: &Connection,
    cursor: &HistoryCursor,
    limit: usize,
) -> AppResult<Vec<HistoryRoundLink>> {
    let sql = format!(
        "SELECT {LINK_COLUMNS} FROM history_round_links \
         WHERE sort_at > ?1 OR (sort_at = ?1 AND user_node_id > ?2) \
         ORDER BY sort_at ASC, user_node_id ASC LIMIT ?3"
    );
    query_links(
        conn,
        &sql,
        params![cursor.sort_at, cursor.user_node_id, limit as i64],
    )
}

pub fn has_links_older_than(conn: &Connection, cursor: &HistoryCursor) -> AppResult<bool> {
    let exists: i64 = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM history_round_links \
         WHERE sort_at < ?1 OR (sort_at = ?1 AND user_node_id < ?2))",
        params![cursor.sort_at, cursor.user_node_id],
        |row| row.get(0),
    )?;
    Ok(exists != 0)
}

pub fn has_links_newer_than(conn: &Connection, cursor: &HistoryCursor) -> AppResult<bool> {
    let exists: i64 = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM history_round_links \
         WHERE sort_at > ?1 OR (sort_at = ?1 AND user_node_id > ?2))",
        params![cursor.sort_at, cursor.user_node_id],
        |row| row.get(0),
    )?;
    Ok(exists != 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppResult;
    use crate::store::db::Database;
    use crate::store::migration;

    fn setup() -> Database {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| -> AppResult<()> {
                migration::run_migrations(conn)?;
                conn.execute(
                    "INSERT INTO conversations \
                        (id, title, is_pinned, active_node_id, created_at, updated_at, last_message_at) \
                     VALUES ('c1', '会话', 0, NULL, 1, 1, 1)",
                    [],
                )?;
                for (id, created_at) in [("u1", 10_i64), ("u2", 20_i64)] {
                    conn.execute(
                        "INSERT INTO conversation_nodes \
                            (id, conversation_id, parent_id, role, content, status, created_at, updated_at, seq) \
                         VALUES (?1, 'c1', NULL, 'user', 'x', 'complete', ?2, ?2, 1)",
                        params![id, created_at],
                    )?;
                }
                Ok(())
            })
            .expect("初始化失败");
        database
    }

    fn link(user_node_id: &str, sort_at: i64) -> HistoryRoundLink {
        HistoryRoundLink {
            user_node_id: user_node_id.to_string(),
            conversation_id: "c1".to_string(),
            sort_at,
        }
    }

    #[test]
    fn link_crud_keyset_and_cascade_cleanup() {
        let database = setup();
        database
            .with_conn(|conn| -> AppResult<()> {
                upsert_link(conn, &link("u1", 10))?;
                upsert_link(conn, &link("u2", 20))?;
                // 同一主键重复写入是更新而不是新增。
                upsert_link(conn, &link("u1", 15))?;
                assert_eq!(count_links(conn)?, 2);
                let all = list_all_links(conn)?;
                assert_eq!(all[0], link("u1", 15));
                assert_eq!(all[1], link("u2", 20));

                let cursor = HistoryCursor {
                    sort_at: 15,
                    user_node_id: "u1".into(),
                };
                assert!(has_links_older_than(conn, &cursor)? == false);
                assert!(has_links_newer_than(conn, &cursor)?);
                assert_eq!(list_links_newer_than(conn, &cursor, 10)?.len(), 1);
                assert!(list_links_older_than(conn, Some(&cursor), 10)?.is_empty());

                // 删除节点触发外键级联删除链接。
                conn.execute("DELETE FROM conversation_nodes WHERE id = 'u1'", [])?;
                assert_eq!(count_links(conn)?, 1);

                // 删除会话同样级联清理。
                conn.execute("DELETE FROM conversations WHERE id = 'c1'", [])?;
                assert_eq!(count_links(conn)?, 0);
                Ok(())
            })
            .expect("链接仓储操作失败");
    }
}
