//! 会话仓储：纯 SQL，不做业务编排。

use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};

use crate::error::{AppError, AppResult};

use super::models::{ConversationNode, ConversationSummary, shorten_preview};
use super::node_store;

const SUMMARY_SELECT: &str = "SELECT c.id, c.title, c.is_pinned, c.created_at, c.updated_at, c.last_message_at, \
    COALESCE((SELECT n.content FROM conversation_nodes n \
        WHERE n.conversation_id = c.id AND n.content <> '' \
        ORDER BY n.seq DESC, n.updated_at DESC LIMIT 1), '') AS preview, \
    EXISTS(SELECT 1 FROM conversation_nodes n WHERE n.conversation_id = c.id) AS has_messages \
    FROM conversations c";

fn map_summary(row: &Row<'_>) -> rusqlite::Result<ConversationSummary> {
    let preview: String = row.get(6)?;
    Ok(ConversationSummary {
        id: row.get(0)?,
        title: row.get(1)?,
        is_pinned: row.get::<_, i64>(2)? != 0,
        is_temp: false,
        preview: shorten_preview(&preview),
        has_messages: row.get::<_, i64>(7)? != 0,
        last_message_at: row.get(5)?,
        created_at: row.get(3)?,
        updated_at: row.get(4)?,
    })
}

pub fn create_conversation_in_db(conn: &Connection, title: &str) -> AppResult<ConversationSummary> {
    let id = uuid::Uuid::new_v4().to_string();
    let now = crate::session::now_millis();
    conn.execute(
        "INSERT INTO conversations (id, title, is_pinned, active_node_id, created_at, updated_at, last_message_at) \
         VALUES (?1, ?2, 0, NULL, ?3, ?3, ?3)",
        params![id, title, now],
    )?;
    Ok(ConversationSummary {
        id,
        title: title.to_string(),
        is_pinned: false,
        is_temp: false,
        preview: String::new(),
        has_messages: false,
        last_message_at: now,
        created_at: now,
        updated_at: now,
    })
}

/// 首条消息落库时创建会话：会话行、节点、活跃节点在同一事务内完成。
pub fn create_conversation_with_nodes_in_db(
    conn: &mut Connection,
    conversation_id: &str,
    title: &str,
    nodes: &[ConversationNode],
    active_node_id: Option<&str>,
) -> AppResult<ConversationSummary> {
    let now = crate::session::now_millis();
    let tx = conn.transaction()?;
    tx.execute(
        "INSERT INTO conversations (id, title, is_pinned, active_node_id, created_at, updated_at, last_message_at) \
         VALUES (?1, ?2, 0, ?3, ?4, ?4, ?4)",
        params![conversation_id, title, active_node_id, now],
    )?;
    node_store::insert_nodes_in_tx(&tx, conversation_id, nodes)?;
    tx.commit()?;

    let preview = nodes
        .iter()
        .rev()
        .find(|node| !node.content.is_empty())
        .map(|node| shorten_preview(&node.content))
        .unwrap_or_default();
    Ok(ConversationSummary {
        id: conversation_id.to_string(),
        title: title.to_string(),
        is_pinned: false,
        is_temp: false,
        preview,
        has_messages: !nodes.is_empty(),
        last_message_at: now,
        created_at: now,
        updated_at: now,
    })
}

pub fn find_conversation_summary(
    conn: &Connection,
    conversation_id: &str,
) -> AppResult<Option<ConversationSummary>> {
    let sql = format!("{SUMMARY_SELECT} WHERE c.id = ?1");
    Ok(conn
        .query_row(&sql, [conversation_id], map_summary)
        .optional()?)
}

pub fn list_conversation_summaries(
    conn: &Connection,
    query: Option<&str>,
) -> AppResult<Vec<ConversationSummary>> {
    let sql = format!(
        "{SUMMARY_SELECT} \
         WHERE (?1 IS NULL OR c.title LIKE ?2 OR EXISTS ( \
             SELECT 1 FROM conversation_nodes n \
             WHERE n.conversation_id = c.id AND n.content LIKE ?2)) \
         AND EXISTS ( \
             SELECT 1 FROM conversation_nodes nx WHERE nx.conversation_id = c.id) \
         ORDER BY c.is_pinned DESC, c.last_message_at DESC, c.updated_at DESC"
    );
    let pattern = format!("%{}%", query.unwrap_or(""));
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![query, pattern], map_summary)?;
    let mut summaries = Vec::new();
    for row in rows {
        summaries.push(row?);
    }
    Ok(summaries)
}

pub fn rename_conversation_in_db(
    conn: &Connection,
    conversation_id: &str,
    title: &str,
) -> AppResult<()> {
    let now = crate::session::now_millis();
    let affected = conn.execute(
        "UPDATE conversations SET title = ?2, updated_at = ?3 WHERE id = ?1",
        params![conversation_id, title, now],
    )?;
    if affected == 0 {
        return Err(AppError::NotFound(format!("会话 {conversation_id} 不存在")));
    }
    Ok(())
}

pub fn set_conversation_pinned_in_db(
    conn: &Connection,
    conversation_id: &str,
    pinned: bool,
) -> AppResult<()> {
    let now = crate::session::now_millis();
    let affected = conn.execute(
        "UPDATE conversations SET is_pinned = ?2, updated_at = ?3 WHERE id = ?1",
        params![conversation_id, pinned as i64, now],
    )?;
    if affected == 0 {
        return Err(AppError::NotFound(format!("会话 {conversation_id} 不存在")));
    }
    Ok(())
}

pub fn toggle_conversation_pinned_in_db(
    conn: &mut Connection,
    conversation_id: &str,
) -> AppResult<ConversationSummary> {
    let tx = conn.transaction()?;
    let current: i64 = tx
        .query_row(
            "SELECT is_pinned FROM conversations WHERE id = ?1",
            [conversation_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| AppError::NotFound(format!("会话 {conversation_id} 不存在")))?;
    let now = crate::session::now_millis();
    tx.execute(
        "UPDATE conversations SET is_pinned = ?2, updated_at = ?3 WHERE id = ?1",
        params![conversation_id, (current == 0) as i64, now],
    )?;
    let summary = find_conversation_summary(&tx, conversation_id)?
        .ok_or_else(|| AppError::NotFound(format!("会话 {conversation_id} 不存在")))?;
    tx.commit()?;
    Ok(summary)
}

pub fn delete_conversation_in_db(conn: &Connection, conversation_id: &str) -> AppResult<()> {
    let affected = conn.execute("DELETE FROM conversations WHERE id = ?1", [conversation_id])?;
    if affected == 0 {
        return Err(AppError::NotFound(format!("会话 {conversation_id} 不存在")));
    }
    Ok(())
}

/// 会话活跃节点变化或节点增删时刷新 `updated_at` / `last_message_at`。
pub fn touch_conversation_in_tx(tx: &Transaction<'_>, conversation_id: &str) -> AppResult<()> {
    let now = crate::session::now_millis();
    tx.execute(
        "UPDATE conversations SET updated_at = ?2, last_message_at = ?2 WHERE id = ?1",
        params![conversation_id, now],
    )?;
    Ok(())
}

pub fn touch_conversation_updated_at_in_tx(
    tx: &Transaction<'_>,
    conversation_id: &str,
) -> AppResult<()> {
    let now = crate::session::now_millis();
    tx.execute(
        "UPDATE conversations SET updated_at = ?2 WHERE id = ?1",
        params![conversation_id, now],
    )?;
    Ok(())
}

/// 应用启动时把上一次异常退出遗留的流式节点标记为中断。
pub fn reset_streaming_nodes_to_interrupted(conn: &mut Connection) -> AppResult<usize> {
    let tx = conn.transaction()?;
    let now = crate::session::now_millis();
    let count = tx.execute(
        "UPDATE conversation_nodes SET status = 'interrupted', updated_at = ?1 WHERE status = 'streaming'",
        params![now],
    )?;
    tx.commit()?;
    Ok(count)
}

/// 清理没有任何消息的会话：空会话只在首条消息落地前短暂存在，
/// 不应长期留在库里，也不应出现在列表中。
pub fn delete_empty_conversations(conn: &Connection) -> AppResult<usize> {
    let count = conn.execute(
        "DELETE FROM conversations WHERE NOT EXISTS ( \
             SELECT 1 FROM conversation_nodes n WHERE n.conversation_id = conversations.id)",
        [],
    )?;
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppResult;
    use crate::session::{new_node_id, now_millis};
    use crate::store::db::Database;
    use crate::store::migration;
    use crate::store::models::{ChatRole, ConversationNode, NodeOrigin, NodeStatus};
    use crate::store::node_store;

    fn setup() -> Database {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| -> AppResult<()> {
                migration::run_migrations(conn)?;
                Ok(())
            })
            .expect("迁移失败");
        database
    }

    fn insert_node(
        database: &Database,
        conversation_id: &str,
        content: &str,
        status: NodeStatus,
    ) -> String {
        let node = ConversationNode {
            id: new_node_id(),
            conversation_id: conversation_id.to_string(),
            parent_id: None,
            role: ChatRole::User,
            content: content.to_string(),
            status,
            origin: NodeOrigin::Generated,
            copied_from_node_id: None,
            tool_calls: vec![],
            error_message: None,
            generation_meta: serde_json::json!({}),
            created_at: now_millis(),
            updated_at: now_millis(),
            seq: 1,
        };
        let node_id = node.id.clone();
        database
            .with_conn(|conn| -> AppResult<()> {
                let tx = conn.transaction()?;
                node_store::insert_nodes_in_tx(&tx, conversation_id, &[node])?;
                tx.commit()?;
                Ok(())
            })
            .expect("插入节点失败");
        node_id
    }

    #[test]
    fn search_matches_title_or_node_content() {
        let database = setup();
        let (work, life) = database
            .with_conn(
                |conn| -> AppResult<(ConversationSummary, ConversationSummary)> {
                    Ok((
                        create_conversation_in_db(conn, "工作")?,
                        create_conversation_in_db(conn, "生活")?,
                    ))
                },
            )
            .expect("创建会话失败");
        insert_node(&database, &work.id, "项目进度", NodeStatus::Complete);
        insert_node(&database, &life.id, "晚饭吃什么", NodeStatus::Complete);

        let by_title = database
            .with_conn(|conn| list_conversation_summaries(conn, Some("工作")))
            .unwrap();
        assert_eq!(by_title.len(), 1);
        assert_eq!(by_title[0].id, work.id);

        let by_content = database
            .with_conn(|conn| list_conversation_summaries(conn, Some("晚饭")))
            .unwrap();
        assert_eq!(by_content.len(), 1);
        assert_eq!(by_content[0].id, life.id);
    }

    #[test]
    fn list_puts_pinned_first() {
        let database = setup();
        let (first, second) = database
            .with_conn(
                |conn| -> AppResult<(ConversationSummary, ConversationSummary)> {
                    Ok((
                        create_conversation_in_db(conn, "较早")?,
                        create_conversation_in_db(conn, "较晚")?,
                    ))
                },
            )
            .expect("创建会话失败");
        // 会话列表只展示有消息的会话。
        insert_node(&database, &first.id, "较早的内容", NodeStatus::Complete);
        insert_node(&database, &second.id, "较晚的内容", NodeStatus::Complete);
        database
            .with_conn(|conn| set_conversation_pinned_in_db(conn, &first.id, true))
            .expect("置顶失败");
        let summaries = database
            .with_conn(|conn| list_conversation_summaries(conn, None))
            .unwrap();
        assert_eq!(summaries[0].id, first.id);
        assert_eq!(summaries[1].id, second.id);
    }

    #[test]
    fn create_with_nodes_sets_has_messages_and_is_listed() {
        let database = setup();
        let conversation_id = new_node_id();
        let user_node = ConversationNode {
            id: new_node_id(),
            conversation_id: conversation_id.clone(),
            parent_id: None,
            role: ChatRole::User,
            content: "首条消息".to_string(),
            status: NodeStatus::Complete,
            origin: NodeOrigin::Generated,
            copied_from_node_id: None,
            tool_calls: vec![],
            error_message: None,
            generation_meta: serde_json::json!({}),
            created_at: now_millis(),
            updated_at: now_millis(),
            seq: 1,
        };
        let summary = database
            .with_conn(|conn| {
                create_conversation_with_nodes_in_db(
                    conn,
                    &conversation_id,
                    "首条消息",
                    std::slice::from_ref(&user_node),
                    Some(&user_node.id),
                )
            })
            .expect("创建失败");
        assert!(summary.has_messages);
        let listed = database
            .with_conn(|conn| list_conversation_summaries(conn, None))
            .unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].has_messages);
    }

    #[test]
    fn toggle_pinned_flips_in_one_call() {
        let database = setup();
        let conversation = database
            .with_conn(|conn| create_conversation_in_db(conn, "会话"))
            .unwrap();
        let first = database
            .with_conn(|conn| toggle_conversation_pinned_in_db(conn, &conversation.id))
            .unwrap();
        assert!(first.is_pinned);
        let second = database
            .with_conn(|conn| toggle_conversation_pinned_in_db(conn, &conversation.id))
            .unwrap();
        assert!(!second.is_pinned);
    }

    #[test]
    fn reset_streaming_nodes_marks_interrupted() {
        let database = setup();
        let conversation = database
            .with_conn(|conn| create_conversation_in_db(conn, "会话"))
            .unwrap();
        let node_id = insert_node(&database, &conversation.id, "半截", NodeStatus::Streaming);
        let repaired = database
            .with_conn(reset_streaming_nodes_to_interrupted)
            .unwrap();
        assert_eq!(repaired, 1);
        let node = database
            .with_conn(|conn| node_store::find_node_by_id(conn, &conversation.id, &node_id))
            .unwrap()
            .expect("节点应存在");
        assert_eq!(node.status, NodeStatus::Interrupted);
    }
}
