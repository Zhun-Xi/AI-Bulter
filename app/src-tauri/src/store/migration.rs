//! 基于 `PRAGMA user_version` 的顺序迁移。每次只追加脚本，不改已发布脚本。

use rusqlite::Connection;

use crate::error::AppResult;

pub const LATEST_SCHEMA_VERSION: i32 = 2;

const MIGRATIONS: &[(i32, &str)] = &[
    (1, include_str!("../../migrations/0001_init.sql")),
    (
        2,
        include_str!("../../migrations/0002_add_node_status_check.sql"),
    ),
];

/// 幂等迁移：已执行过的版本会跳过。
pub fn run_migrations(conn: &mut Connection) -> AppResult<()> {
    let current_version: i32 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
    for (version, sql) in MIGRATIONS {
        if *version <= current_version {
            continue;
        }
        let tx = conn.transaction()?;
        tx.execute_batch(sql)?;
        tx.pragma_update(None, "user_version", *version)?;
        tx.commit()?;
        tracing::info!(version = *version, "已执行数据库迁移");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::db::Database;

    fn table_exists(conn: &Connection, name: &str) -> bool {
        conn.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
            [name],
            |row| row.get::<_, i64>(0),
        )
        .unwrap_or(0)
            > 0
    }

    fn index_exists(conn: &Connection, name: &str) -> bool {
        conn.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?1",
            [name],
            |row| row.get::<_, i64>(0),
        )
        .unwrap_or(0)
            > 0
    }

    #[test]
    fn migrations_create_schema_and_are_idempotent() {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| {
                run_migrations(conn)?;
                run_migrations(conn)?;
                let version: i32 =
                    conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
                assert_eq!(version, LATEST_SCHEMA_VERSION);
                for table in [
                    "conversations",
                    "conversation_nodes",
                    "model_configs",
                    "app_settings",
                ] {
                    assert!(table_exists(conn, table), "表 {table} 不存在");
                }
                Ok(())
            })
            .expect("迁移执行失败");
    }

    #[test]
    fn migration_rebuilds_node_status_check_on_existing_v1_database() {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| {
                // 模拟已发布的 v1 库：只执行 0001，版本停在 1。
                conn.execute_batch(include_str!("../../migrations/0001_init.sql"))?;
                conn.pragma_update(None, "user_version", 1)?;
                conn.execute(
                    "INSERT INTO conversations \
                        (id, title, is_pinned, created_at, updated_at, last_message_at) \
                     VALUES ('c1', '标题', 0, 1, 1, 1)",
                    [],
                )?;
                conn.execute(
                    "INSERT INTO conversation_nodes \
                        (id, conversation_id, parent_id, role, content, status, created_at, updated_at, seq) \
                     VALUES ('n1', 'c1', NULL, 'user', '你好', 'complete', 1, 1, 1)",
                    [],
                )?;
                conn.execute(
                    "INSERT INTO conversation_nodes \
                        (id, conversation_id, parent_id, role, content, status, created_at, updated_at, seq) \
                     VALUES ('n1b', 'c1', 'n1', 'assistant', '回复', 'complete', 2, 2, 1)",
                    [],
                )?;

                run_migrations(conn)?;
                run_migrations(conn)?;

                let version: i32 =
                    conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
                assert_eq!(version, LATEST_SCHEMA_VERSION);

                // 旧数据与父子关系完整保留。
                let node_count: i64 =
                    conn.query_row("SELECT COUNT(*) FROM conversation_nodes", [], |row| row.get(0))?;
                assert_eq!(node_count, 2);
                let content: String = conn.query_row(
                    "SELECT content FROM conversation_nodes WHERE id = 'n1'",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(content, "你好");
                let child_parent: String = conn.query_row(
                    "SELECT parent_id FROM conversation_nodes WHERE id = 'n1b'",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(child_parent, "n1");

                // 自引用外键仍然有效：父节点不存在时写入失败。
                let orphan = conn.execute(
                    "INSERT INTO conversation_nodes \
                        (id, conversation_id, parent_id, role, content, status, created_at, updated_at, seq) \
                     VALUES ('n3', 'c1', 'missing', 'user', '孤儿', 'complete', 3, 3, 1)",
                    [],
                );
                assert!(orphan.is_err(), "自引用外键应拒绝不存在的父节点");

                // 重建后的 CHECK 生效。
                let invalid_status = conn.execute(
                    "INSERT INTO conversation_nodes \
                        (id, conversation_id, parent_id, role, content, status, created_at, updated_at, seq) \
                     VALUES ('n2', 'c1', NULL, 'user', '非法', 'bogus', 4, 4, 1)",
                    [],
                );
                assert!(invalid_status.is_err(), "非法状态应被 CHECK 拒绝");

                // 索引随表重建一并恢复。
                for index in ["idx_conversation_nodes_parent", "idx_conversation_nodes_updated"] {
                    assert!(index_exists(conn, index), "索引 {index} 不存在");
                }
                Ok(())
            })
            .expect("v1 库升级失败");
    }
}
