//! 基于 `PRAGMA user_version` 的顺序迁移。每次只追加脚本，不改已发布脚本。

use rusqlite::Connection;

use crate::error::AppResult;

pub const LATEST_SCHEMA_VERSION: i32 = 1;

const MIGRATIONS: &[(i32, &str)] = &[(1, include_str!("../../migrations/0001_init.sql"))];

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
}
