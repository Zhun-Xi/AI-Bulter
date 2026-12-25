//! 全历史索引维护：首次回填与单会话增量重建。

use std::collections::{HashMap, HashSet};

use rusqlite::{Connection, OptionalExtension};

use crate::error::AppResult;
use crate::session::session_registry::SessionRegistry;
use crate::store::history_index_store;
use crate::store::models::{ChatRole, ConversationNode};
use crate::store::{node_store, settings_store};

pub const HISTORY_INDEX_VERSION_KEY: &str = "history.index.version";
pub const HISTORY_INDEX_VERSION: &str = "1";

/// 从活跃节点回溯到根的活跃路径（与会话页上下文算法一致）。
///
/// 对断裂/缺失节点做防御性截断，避免查询或维护因单条坏数据整体失败。
pub(crate) fn build_active_path(
    nodes: &[ConversationNode],
    active_node_id: Option<&str>,
) -> Vec<ConversationNode> {
    let Some(active_id) = active_node_id else {
        return Vec::new();
    };
    let by_id: HashMap<&str, &ConversationNode> =
        nodes.iter().map(|node| (node.id.as_str(), node)).collect();
    let mut path = Vec::new();
    let mut seen = HashSet::new();
    let mut cursor = Some(active_id);
    while let Some(node_id) = cursor {
        if !seen.insert(node_id) {
            break;
        }
        let Some(node) = by_id.get(node_id) else {
            break;
        };
        path.push((*node).clone());
        cursor = node.parent_id.as_deref();
    }
    path.reverse();
    path
}

fn list_all_conversation_ids(conn: &Connection) -> AppResult<Vec<String>> {
    let mut stmt = conn.prepare("SELECT id FROM conversations ORDER BY id")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut ids = Vec::new();
    for row in rows {
        ids.push(row?);
    }
    Ok(ids)
}

/// 首次启动（或索引版本提升）时全量回填；已是最新版本时不做任何扫描。
///
/// 返回 `true` 表示本次执行了回填。
pub fn ensure_bootstrapped(conn: &mut Connection) -> AppResult<bool> {
    if settings_store::get_setting(conn, HISTORY_INDEX_VERSION_KEY)?.as_deref()
        == Some(HISTORY_INDEX_VERSION)
    {
        return Ok(false);
    }
    let tx = conn.transaction()?;
    if settings_store::get_setting(&tx, HISTORY_INDEX_VERSION_KEY)?.as_deref()
        == Some(HISTORY_INDEX_VERSION)
    {
        tx.commit()?;
        return Ok(false);
    }
    history_index_store::delete_all_links(&tx)?;
    for conversation_id in list_all_conversation_ids(&tx)? {
        reconcile_conversation(&tx, &conversation_id)?;
    }
    settings_store::set_setting(&tx, HISTORY_INDEX_VERSION_KEY, HISTORY_INDEX_VERSION)?;
    tx.commit()?;
    Ok(true)
}

/// 按当前活跃分支重建单个会话的用户节点链接。
///
/// 临时会话不进入索引；会话不存在时清理残留链接。
/// 调用方应尽量在触发写入的同一事务内调用，失败会向上返回并回滚。
pub fn reconcile_conversation(conn: &Connection, conversation_id: &str) -> AppResult<()> {
    if SessionRegistry::is_temp_id(conversation_id) {
        history_index_store::delete_links_for_conversation(conn, conversation_id)?;
        return Ok(());
    }
    let active_row: Option<Option<String>> = conn
        .query_row(
            "SELECT active_node_id FROM conversations WHERE id = ?1",
            [conversation_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(active_node_id) = active_row else {
        history_index_store::delete_links_for_conversation(conn, conversation_id)?;
        return Ok(());
    };
    let nodes = node_store::list_nodes_of_conversation(conn, conversation_id)?;
    let path = build_active_path(&nodes, active_node_id.as_deref());
    let links: Vec<(String, i64)> = path
        .iter()
        .filter(|node| node.role == ChatRole::User)
        .map(|node| (node.id.clone(), node.created_at))
        .collect();
    history_index_store::replace_conversation_links(conn, conversation_id, &links)?;
    Ok(())
}

/// 全量重建所有会话的链接（不改变版本标记；诊断/测试用）。
pub fn reconcile_all(conn: &mut Connection) -> AppResult<()> {
    let tx = conn.transaction()?;
    history_index_store::delete_all_links(&tx)?;
    for conversation_id in list_all_conversation_ids(&tx)? {
        reconcile_conversation(&tx, &conversation_id)?;
    }
    tx.commit()?;
    Ok(())
}
