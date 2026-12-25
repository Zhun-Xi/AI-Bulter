//! 会话节点仓储：纯 SQL，不做业务编排。

use std::collections::HashMap;

use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};

use crate::error::{AppError, AppResult};

use super::models::{
    ChatRole, ConversationAttachment, ConversationNode, MessageBlock, NodeOrigin, NodeStatus,
    SummaryItem, ToolCallView,
};

const NODE_COLUMNS: &str = "id, conversation_id, parent_id, role, content, status, origin, \
    copied_from_node_id, tool_calls, generation_meta, created_at, updated_at, seq, attachments, \
    reasoning_content, blocks, process_items";

fn invalid_text(index: usize, column: &str) -> rusqlite::Error {
    rusqlite::Error::InvalidColumnType(index, column.to_string(), rusqlite::types::Type::Text)
}

fn map_node(row: &Row<'_>) -> rusqlite::Result<ConversationNode> {
    let role_text: String = row.get(3)?;
    let status_text: String = row.get(5)?;
    let origin_text: String = row.get(6)?;
    let tool_calls_text: String = row.get(8)?;
    let generation_meta_text: String = row.get(9)?;
    let attachments_text: String = row.get(13)?;
    let blocks_text: String = row.get(15)?;
    let process_items_text: String = row.get(16)?;
    let generation_meta: serde_json::Value =
        serde_json::from_str(&generation_meta_text).unwrap_or_else(|_| serde_json::json!({}));
    let error_message = generation_meta
        .get("error")
        .and_then(|value| value.as_str())
        .map(str::to_string);
    Ok(ConversationNode {
        id: row.get(0)?,
        conversation_id: row.get(1)?,
        parent_id: row.get(2)?,
        role: ChatRole::from_db(&role_text).ok_or_else(|| invalid_text(3, "role"))?,
        content: row.get(4)?,
        reasoning_content: row.get(14)?,
        status: NodeStatus::from_db(&status_text).ok_or_else(|| invalid_text(5, "status"))?,
        origin: NodeOrigin::from_db(&origin_text).ok_or_else(|| invalid_text(6, "origin"))?,
        copied_from_node_id: row.get(7)?,
        tool_calls: serde_json::from_str::<Vec<ToolCallView>>(&tool_calls_text).unwrap_or_default(),
        blocks: serde_json::from_str::<Vec<MessageBlock>>(&blocks_text).unwrap_or_default(),
        process_items: serde_json::from_str::<Vec<SummaryItem>>(&process_items_text)
            .unwrap_or_default(),
        attachments: serde_json::from_str::<Vec<ConversationAttachment>>(&attachments_text)
            .unwrap_or_default(),
        error_message,
        generation_meta,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
        seq: row.get(12)?,
    })
}

pub fn insert_nodes_in_tx(
    tx: &Transaction<'_>,
    conversation_id: &str,
    nodes: &[ConversationNode],
) -> AppResult<()> {
    let mut stmt = tx.prepare(
        "INSERT INTO conversation_nodes \
         (id, conversation_id, parent_id, role, content, status, origin, copied_from_node_id, \
          tool_calls, generation_meta, created_at, updated_at, seq, attachments, reasoning_content, \
          blocks, process_items) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
    )?;
    for node in nodes {
        let tool_calls = serde_json::to_string(&node.tool_calls).unwrap_or_else(|_| "[]".into());
        let attachments =
            serde_json::to_string(&node.attachments).unwrap_or_else(|_| "[]".into());
        let blocks = serde_json::to_string(&node.blocks).unwrap_or_else(|_| "[]".into());
        let process_items =
            serde_json::to_string(&node.process_items).unwrap_or_else(|_| "[]".into());
        let generation_meta = node.generation_meta.to_string();
        stmt.execute(params![
            node.id,
            conversation_id,
            node.parent_id,
            node.role.as_str(),
            node.content,
            node.status.as_str(),
            node.origin.as_str(),
            node.copied_from_node_id,
            tool_calls,
            generation_meta,
            node.created_at,
            node.updated_at,
            node.seq,
            attachments,
            node.reasoning_content,
            blocks,
            process_items,
        ])?;
    }
    Ok(())
}

pub fn list_nodes_of_conversation(
    conn: &Connection,
    conversation_id: &str,
) -> AppResult<Vec<ConversationNode>> {
    let sql = format!(
        "SELECT {NODE_COLUMNS} FROM conversation_nodes WHERE conversation_id = ?1 \
         ORDER BY created_at ASC, seq ASC, id ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([conversation_id], map_node)?;
    let mut nodes = Vec::new();
    for row in rows {
        nodes.push(row?);
    }
    Ok(nodes)
}

/// 批量读取一组会话的全部节点，按会话分组；组内顺序与会话页一致。
pub fn list_nodes_by_conversations(
    conn: &Connection,
    conversation_ids: &[String],
) -> AppResult<HashMap<String, Vec<ConversationNode>>> {
    let mut grouped: HashMap<String, Vec<ConversationNode>> = HashMap::new();
    if conversation_ids.is_empty() {
        return Ok(grouped);
    }
    let placeholders = vec!["?"; conversation_ids.len()].join(", ");
    let sql = format!(
        "SELECT {NODE_COLUMNS} FROM conversation_nodes \
         WHERE conversation_id IN ({placeholders}) \
         ORDER BY conversation_id ASC, created_at ASC, seq ASC, id ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(
        rusqlite::params_from_iter(conversation_ids.iter().map(String::as_str)),
        map_node,
    )?;
    for row in rows {
        let node = row?;
        grouped
            .entry(node.conversation_id.clone())
            .or_default()
            .push(node);
    }
    Ok(grouped)
}

pub fn find_node_by_id(
    conn: &Connection,
    conversation_id: &str,
    node_id: &str,
) -> AppResult<Option<ConversationNode>> {
    let sql = format!(
        "SELECT {NODE_COLUMNS} FROM conversation_nodes WHERE conversation_id = ?1 AND id = ?2"
    );
    Ok(conn
        .query_row(&sql, params![conversation_id, node_id], map_node)
        .optional()?)
}

pub fn get_active_node_id_of_conversation(
    conn: &Connection,
    conversation_id: &str,
) -> AppResult<Option<String>> {
    let active = conn
        .query_row(
            "SELECT active_node_id FROM conversations WHERE id = ?1",
            [conversation_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?;
    Ok(active.flatten())
}

pub fn set_active_node_id_in_tx(
    tx: &Transaction<'_>,
    conversation_id: &str,
    active_node_id: Option<&str>,
) -> AppResult<()> {
    tx.execute(
        "UPDATE conversations SET active_node_id = ?2 WHERE id = ?1",
        params![conversation_id, active_node_id],
    )?;
    Ok(())
}

pub fn delete_node_ids_in_tx(
    tx: &Transaction<'_>,
    conversation_id: &str,
    node_ids: &[String],
) -> AppResult<usize> {
    let mut stmt =
        tx.prepare("DELETE FROM conversation_nodes WHERE conversation_id = ?1 AND id = ?2")?;
    let mut deleted = 0;
    for node_id in node_ids {
        deleted += stmt.execute(params![conversation_id, node_id])?;
    }
    Ok(deleted)
}

pub fn max_seq_among_siblings(
    conn: &Connection,
    conversation_id: &str,
    parent_id: Option<&str>,
) -> AppResult<i64> {
    let value = match parent_id {
        Some(parent_id) => conn.query_row(
            "SELECT COALESCE(MAX(seq), 0) FROM conversation_nodes \
             WHERE conversation_id = ?1 AND parent_id = ?2",
            params![conversation_id, parent_id],
            |row| row.get::<_, i64>(0),
        )?,
        None => conn.query_row(
            "SELECT COALESCE(MAX(seq), 0) FROM conversation_nodes \
             WHERE conversation_id = ?1 AND parent_id IS NULL",
            params![conversation_id],
            |row| row.get::<_, i64>(0),
        )?,
    };
    Ok(value)
}

/// 流式结束后一次性回写节点内容与状态。
pub fn update_node_after_stream(conn: &Connection, node: &ConversationNode) -> AppResult<()> {
    let affected = conn.execute(
        "UPDATE conversation_nodes \
         SET content = ?2, reasoning_content = ?3, status = ?4, tool_calls = ?5, \
             generation_meta = ?6, updated_at = ?7, blocks = ?8, process_items = ?9 \
         WHERE id = ?1",
        params![
            node.id,
            node.content,
            node.reasoning_content,
            node.status.as_str(),
            serde_json::to_string(&node.tool_calls).unwrap_or_else(|_| "[]".into()),
            node.generation_meta.to_string(),
            node.updated_at,
            serde_json::to_string(&node.blocks).unwrap_or_else(|_| "[]".into()),
            serde_json::to_string(&node.process_items).unwrap_or_else(|_| "[]".into()),
        ],
    )?;
    if affected == 0 {
        return Err(AppError::NotFound(format!("节点 {} 不存在", node.id)));
    }
    Ok(())
}

/// 流式过程中节流写入已生成内容、思考内容、结构化消息块与过程摘要，只更新时间，不改变节点状态。
///
/// 节点已经结束时（status 不再是 streaming）更新 0 行视为正常，不报错。
pub fn update_streaming_node_content(
    conn: &Connection,
    conversation_id: &str,
    node_id: &str,
    content: &str,
    reasoning_content: &str,
    blocks: &[MessageBlock],
    process_items: &[SummaryItem],
) -> AppResult<()> {
    conn.execute(
        "UPDATE conversation_nodes \
         SET content = ?3, reasoning_content = ?4, blocks = ?5, process_items = ?6, updated_at = ?7 \
         WHERE id = ?2 AND conversation_id = ?1 AND status = 'streaming'",
        params![
            conversation_id,
            node_id,
            content,
            reasoning_content,
            serde_json::to_string(blocks).unwrap_or_else(|_| "[]".into()),
            serde_json::to_string(process_items).unwrap_or_else(|_| "[]".into()),
            crate::session::now_millis()
        ],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppResult;
    use crate::session::{new_node_id, now_millis};
    use crate::store::conversation_store;
    use crate::store::db::Database;
    use crate::store::migration;

    #[test]
    fn error_message_is_derived_from_generation_meta() {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| -> AppResult<()> {
                migration::run_migrations(conn)?;
                Ok(())
            })
            .expect("迁移失败");
        let conversation = database
            .with_conn(|conn| conversation_store::create_conversation_in_db(conn, "错误会话"))
            .expect("创建会话失败");

        let node = ConversationNode {
            id: new_node_id(),
            conversation_id: conversation.id.clone(),
            parent_id: None,
            role: ChatRole::Assistant,
            content: String::new(),
            reasoning_content: String::new(),
            status: NodeStatus::Error,
            origin: NodeOrigin::Generated,
            copied_from_node_id: None,
            tool_calls: vec![],
            blocks: vec![],
            process_items: vec![],
            attachments: vec![ConversationAttachment {
                name: "a.txt".into(),
                text: "hello".into(),
                source_path: None,
                kind: "text".into(),
                mime_type: None,
                images: Vec::new(),
            }],
            error_message: None,
            generation_meta: serde_json::json!({ "error": "网络中断" }),
            created_at: now_millis(),
            updated_at: now_millis(),
            seq: 1,
        };
        let node_id = node.id.clone();
        database
            .with_conn(|conn| -> AppResult<()> {
                let tx = conn.transaction()?;
                insert_nodes_in_tx(&tx, &conversation.id, &[node])?;
                tx.commit()?;
                Ok(())
            })
            .expect("插入节点失败");

        let stored = database
            .with_conn(|conn| find_node_by_id(conn, &conversation.id, &node_id))
            .expect("读取节点失败")
            .expect("节点应存在");
        assert_eq!(stored.error_message.as_deref(), Some("网络中断"));
        assert_eq!(stored.generation_meta["error"], "网络中断");
        assert_eq!(stored.attachments[0].name, "a.txt");
        assert_eq!(stored.attachments[0].text, "hello");

        let value = serde_json::to_value(&stored).expect("序列化失败");
        assert_eq!(value["errorMessage"], "网络中断");
        assert_eq!(value["attachments"][0]["name"], "a.txt");
    }

    #[test]
    fn streaming_partial_persists_content_and_reasoning_separately() {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| -> AppResult<()> {
                migration::run_migrations(conn)?;
                Ok(())
            })
            .expect("迁移失败");
        let conversation = database
            .with_conn(|conn| conversation_store::create_conversation_in_db(conn, "思考会话"))
            .expect("创建会话失败");

        let node = ConversationNode {
            id: new_node_id(),
            conversation_id: conversation.id.clone(),
            parent_id: None,
            role: ChatRole::Assistant,
            content: String::new(),
            reasoning_content: String::new(),
            status: NodeStatus::Streaming,
            origin: NodeOrigin::Generated,
            copied_from_node_id: None,
            tool_calls: vec![],
            blocks: vec![],
            process_items: vec![],
            attachments: vec![],
            error_message: None,
            generation_meta: serde_json::Value::Null,
            created_at: now_millis(),
            updated_at: now_millis(),
            seq: 1,
        };
        let node_id = node.id.clone();
        database
            .with_conn(|conn| -> AppResult<()> {
                let tx = conn.transaction()?;
                insert_nodes_in_tx(&tx, &conversation.id, &[node])?;
                tx.commit()?;
                Ok(())
            })
            .expect("插入节点失败");

        database
            .with_conn(|conn| -> AppResult<()> {
                update_streaming_node_content(
                    conn,
                    &conversation.id,
                    &node_id,
                    "正文",
                    "思考",
                    &[],
                    &[],
                )
            })
            .expect("流式写入失败");

        let stored = database
            .with_conn(|conn| find_node_by_id(conn, &conversation.id, &node_id))
            .expect("读取节点失败")
            .expect("节点应存在");
        assert_eq!(stored.content, "正文");
        assert_eq!(stored.reasoning_content, "思考");
        // 正文与思考是两列，互不覆盖。
        assert_ne!(stored.content, stored.reasoning_content);
    }
}
