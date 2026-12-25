//! 临时会话转正式会话：在调用方的事务里一次性写入会话与全部节点。

use rusqlite::{Transaction, params};

use crate::error::AppResult;
use crate::store::node_store;

use super::now_millis;
use super::temp_session_store::TempConversation;

pub fn write_temp_conversation_into_db(
    tx: &Transaction<'_>,
    temp: &TempConversation,
    new_conversation_id: &str,
    title: &str,
) -> AppResult<()> {
    let now = now_millis();
    tx.execute(
        "INSERT INTO conversations (id, title, is_pinned, active_node_id, created_at, updated_at, last_message_at, title_source) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            new_conversation_id,
            title,
            temp.summary.is_pinned as i64,
            temp.active_node_id,
            temp.summary.created_at,
            now,
            temp.summary.last_message_at.max(temp.summary.created_at),
            temp.title_source.as_str()
        ],
    )?;
    node_store::insert_nodes_in_tx(tx, new_conversation_id, &temp.nodes)?;
    crate::history::index::reconcile_conversation(tx, new_conversation_id)?;
    Ok(())
}
