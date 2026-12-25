//! 启动时的会话树一致性修复。
//!
//! 只处理已落库的正式会话；临时会话仅存在于内存，重启即消失，无需修复。

use std::collections::HashSet;

use rusqlite::{Connection, params};

use crate::error::AppResult;
use crate::store::models::ConversationNode;
use crate::store::node_store;

/// 修复结果，供启动日志使用。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RepairReport {
    /// 活跃节点失效并被回落的会话数。
    pub active_node_repairs: usize,
    /// 父节点缺失并被改为根节点的节点数。
    pub orphan_parent_repairs: usize,
}

impl RepairReport {
    pub fn is_empty(&self) -> bool {
        self.active_node_repairs == 0 && self.orphan_parent_repairs == 0
    }
}

/// 遍历所有正式会话，修复两类不一致：
/// - `active_node_id` 指向不存在的节点：回落到 `updated_at`、`seq` 最大的叶子节点，没有节点则置 NULL；
/// - 节点 `parent_id` 非空但不在该会话节点集合中：改为根节点并在 `generation_meta` 标记修复。
pub fn repair_conversations(conn: &mut Connection) -> AppResult<RepairReport> {
    let conversation_ids = list_conversation_ids(conn)?;
    let now = crate::session::now_millis();
    let mut report = RepairReport::default();

    let tx = conn.transaction()?;
    let mut affected_conversations = Vec::new();
    for conversation_id in conversation_ids {
        let mut nodes = node_store::list_nodes_of_conversation(&tx, &conversation_id)?;
        let known_ids: HashSet<String> = nodes.iter().map(|node| node.id.clone()).collect();
        let mut affected = false;

        for node in nodes.iter_mut() {
            let Some(parent_id) = node.parent_id.as_deref() else {
                continue;
            };
            if known_ids.contains(parent_id) {
                continue;
            }
            node.parent_id = None;
            node.generation_meta = mark_repaired_meta(&node.generation_meta);
            node.updated_at = now;
            write_repaired_parent(&tx, node)?;
            report.orphan_parent_repairs += 1;
            affected = true;
        }

        let active_node_id = node_store::get_active_node_id_of_conversation(&tx, &conversation_id)?;
        let active_invalid = active_node_id
            .as_deref()
            .is_some_and(|id| !known_ids.contains(id));
        if active_invalid {
            let next_active = latest_leaf_id(&nodes);
            node_store::set_active_node_id_in_tx(&tx, &conversation_id, next_active.as_deref())?;
            report.active_node_repairs += 1;
            affected = true;
        }
        if affected {
            affected_conversations.push(conversation_id);
        }
    }
    // 修复改变了活跃路径/父子关系时同步重建历史索引，避免后续启动索引漂移。
    for conversation_id in &affected_conversations {
        crate::history::index::reconcile_conversation(&tx, conversation_id)?;
    }
    tx.commit()?;

    Ok(report)
}

fn list_conversation_ids(conn: &Connection) -> AppResult<Vec<String>> {
    let mut stmt = conn.prepare("SELECT id FROM conversations ORDER BY id")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut ids = Vec::new();
    for row in rows {
        ids.push(row?);
    }
    Ok(ids)
}

/// 叶子节点 = 没有任何子节点；多个叶子按 `(updated_at, seq)` 取最新。
fn latest_leaf_id(nodes: &[ConversationNode]) -> Option<String> {
    nodes
        .iter()
        .filter(|node| {
            !nodes
                .iter()
                .any(|candidate| candidate.parent_id.as_deref() == Some(node.id.as_str()))
        })
        .max_by_key(|node| (node.updated_at, node.seq))
        .map(|node| node.id.clone())
}

/// 写入修复标记，保留 `generation_meta` 中的其他字段。
fn mark_repaired_meta(current: &serde_json::Value) -> serde_json::Value {
    let mut meta = if current.is_object() {
        current.clone()
    } else {
        serde_json::json!({})
    };
    meta["repaired"] = serde_json::Value::String("missing_parent".into());
    meta
}

fn write_repaired_parent(conn: &Connection, node: &ConversationNode) -> AppResult<()> {
    conn.execute(
        "UPDATE conversation_nodes \
         SET parent_id = NULL, generation_meta = ?2, updated_at = ?3 \
         WHERE id = ?1",
        params![node.id, node.generation_meta.to_string(), node.updated_at],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppResult;
    use crate::session::new_node_id;
    use crate::store::db::Database;
    use crate::store::migration;
    use crate::store::models::{ChatRole, NodeOrigin, NodeStatus};
    use crate::store::{conversation_store, node_store};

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

    fn create_conversation(database: &Database) -> String {
        database
            .with_conn(|conn| conversation_store::create_conversation_in_db(conn, "修复会话"))
            .expect("创建会话失败")
            .id
    }

    fn insert_node(
        database: &Database,
        conversation_id: &str,
        parent_id: Option<&str>,
        content: &str,
        updated_at: i64,
        seq: i64,
    ) -> String {
        let node = ConversationNode {
            id: new_node_id(),
            conversation_id: conversation_id.to_string(),
            parent_id: parent_id.map(str::to_string),
            role: ChatRole::User,
            content: content.to_string(),
            reasoning_content: String::new(),
            status: NodeStatus::Complete,
            origin: NodeOrigin::Generated,
            copied_from_node_id: None,
            tool_calls: Vec::new(),
            blocks: Vec::new(),
            process_items: Vec::new(),
            attachments: Vec::new(),
            error_message: None,
            generation_meta: serde_json::json!({}),
            created_at: updated_at,
            updated_at,
            seq,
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

    fn set_active_node(database: &Database, conversation_id: &str, node_id: &str) {
        database
            .with_conn(|conn| -> AppResult<()> {
                conn.execute(
                    "UPDATE conversations SET active_node_id = ?2 WHERE id = ?1",
                    params![conversation_id, node_id],
                )?;
                Ok(())
            })
            .expect("设置活跃节点失败");
    }

    #[test]
    fn active_node_falls_back_to_latest_leaf() {
        let database = setup();
        let conversation_id = create_conversation(&database);
        let root = insert_node(&database, &conversation_id, None, "u1", 1, 1);
        insert_node(&database, &conversation_id, Some(&root), "a1", 2, 1);
        let newest_leaf = insert_node(&database, &conversation_id, Some(&root), "u2", 3, 2);

        set_active_node(&database, &conversation_id, "ghost-node");

        let report = database.with_conn(repair_conversations).expect("修复失败");
        assert_eq!(report.active_node_repairs, 1);
        assert_eq!(report.orphan_parent_repairs, 0);

        let active = database
            .with_conn(|conn| {
                node_store::get_active_node_id_of_conversation(conn, &conversation_id)
            })
            .expect("读取活跃节点失败");
        assert_eq!(active, Some(newest_leaf));
    }

    #[test]
    fn empty_conversation_active_node_is_cleared() {
        let database = setup();
        let conversation_id = create_conversation(&database);
        set_active_node(&database, &conversation_id, "ghost-node");

        let report = database.with_conn(repair_conversations).expect("修复失败");
        assert_eq!(report.active_node_repairs, 1);

        let active = database
            .with_conn(|conn| {
                node_store::get_active_node_id_of_conversation(conn, &conversation_id)
            })
            .expect("读取活跃节点失败");
        assert_eq!(active, None);
    }

    #[test]
    fn missing_parent_becomes_root_and_records_marker() {
        let database = setup();
        let conversation_id = create_conversation(&database);
        let root = insert_node(&database, &conversation_id, None, "u1", 1, 1);
        set_active_node(&database, &conversation_id, &root);

        // 外键开启时插不进孤儿节点，测试期间临时关闭，插入后立即恢复。
        database
            .with_conn(|conn| -> AppResult<()> {
                conn.pragma_update(None, "foreign_keys", "OFF")?;
                conn.execute(
                    "INSERT INTO conversation_nodes \
                        (id, conversation_id, parent_id, role, content, status, origin, \
                         tool_calls, generation_meta, created_at, updated_at, seq) \
                     VALUES ('orphan', ?1, 'missing-parent', 'user', '孤儿', 'complete', \
                             'generated', '[]', '{\"error\":\"旧错误\"}', 5, 5, 2)",
                    [&conversation_id],
                )?;
                conn.pragma_update(None, "foreign_keys", "ON")?;
                Ok(())
            })
            .expect("插入孤儿节点失败");

        let report = database.with_conn(repair_conversations).expect("修复失败");
        assert_eq!(report.orphan_parent_repairs, 1);
        assert_eq!(report.active_node_repairs, 0);

        let repaired = database
            .with_conn(|conn| node_store::find_node_by_id(conn, &conversation_id, "orphan"))
            .expect("读取节点失败")
            .expect("孤儿节点应存在");
        assert_eq!(repaired.parent_id, None);
        assert_eq!(repaired.generation_meta["repaired"], "missing_parent");
        // 原有字段保留。
        assert_eq!(repaired.generation_meta["error"], "旧错误");
        assert!(repaired.updated_at > 5);
    }

    #[test]
    fn consistent_conversation_is_not_modified() {
        let database = setup();
        let conversation_id = create_conversation(&database);
        let root = insert_node(&database, &conversation_id, None, "u1", 1, 1);
        let child = insert_node(&database, &conversation_id, Some(&root), "a1", 2, 1);
        set_active_node(&database, &conversation_id, &child);

        let report = database.with_conn(repair_conversations).expect("修复失败");
        assert!(report.is_empty());

        let nodes = database
            .with_conn(|conn| node_store::list_nodes_of_conversation(conn, &conversation_id))
            .expect("读取节点失败");
        assert_eq!(nodes.len(), 2);
        let root_node = nodes
            .iter()
            .find(|node| node.id == root)
            .expect("根节点应存在");
        assert_eq!(root_node.parent_id, None);
        assert_eq!(root_node.updated_at, 1);
        let child_node = nodes
            .iter()
            .find(|node| node.id == child)
            .expect("子节点应存在");
        assert_eq!(child_node.parent_id.as_deref(), Some(root.as_str()));
        assert_eq!(child_node.updated_at, 2);

        let active = database
            .with_conn(|conn| {
                node_store::get_active_node_id_of_conversation(conn, &conversation_id)
            })
            .expect("读取活跃节点失败");
        assert_eq!(active, Some(child));
    }

    #[test]
    fn repair_is_idempotent() {
        let database = setup();
        let conversation_id = create_conversation(&database);
        let root = insert_node(&database, &conversation_id, None, "u1", 1, 1);
        insert_node(&database, &conversation_id, Some(&root), "a1", 2, 1);
        set_active_node(&database, &conversation_id, "ghost-node");

        let first = database
            .with_conn(repair_conversations)
            .expect("首次修复失败");
        assert_eq!(first.active_node_repairs, 1);
        let second = database
            .with_conn(repair_conversations)
            .expect("二次修复失败");
        assert!(second.is_empty());

        let active = database
            .with_conn(|conn| {
                node_store::get_active_node_id_of_conversation(conn, &conversation_id)
            })
            .expect("读取活跃节点失败");
        assert!(active.is_some(), "修复后的活跃节点应落在真实节点上");
    }
}
