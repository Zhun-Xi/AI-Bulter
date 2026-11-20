//! 工具审批规则仓储：按模型名保存长期策略，仅接受 `allow` / `deny`。

use rusqlite::{Connection, OptionalExtension, params};

use crate::error::{AppError, AppResult};

const VALID_POLICIES: [&str; 2] = ["allow", "deny"];

pub fn find_tool_approval_policy(conn: &Connection, model_name: &str) -> AppResult<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT policy FROM tool_approval_rules WHERE model_name = ?1",
            [model_name],
            |row| row.get::<_, String>(0),
        )
        .optional()?)
}

pub fn upsert_tool_approval_policy(
    conn: &Connection,
    model_name: &str,
    policy: &str,
) -> AppResult<()> {
    if !VALID_POLICIES.contains(&policy) {
        return Err(AppError::InvalidInput(format!(
            "工具审批策略只接受 allow 或 deny，收到 {policy}"
        )));
    }
    conn.execute(
        "INSERT INTO tool_approval_rules (model_name, policy, updated_at) \
         VALUES (?1, ?2, ?3) \
         ON CONFLICT(model_name) DO UPDATE SET policy = excluded.policy, updated_at = excluded.updated_at",
        params![model_name, policy, crate::session::now_millis()],
    )?;
    Ok(())
}

pub fn delete_tool_approval_policy(conn: &Connection, model_name: &str) -> AppResult<()> {
    conn.execute(
        "DELETE FROM tool_approval_rules WHERE model_name = ?1",
        [model_name],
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

    #[test]
    fn upsert_finds_and_overwrites_policy() {
        let database = setup();
        database
            .with_conn(|conn| {
                assert!(find_tool_approval_policy(conn, "builtin__echo")?.is_none());

                upsert_tool_approval_policy(conn, "builtin__echo", "allow")?;
                assert_eq!(
                    find_tool_approval_policy(conn, "builtin__echo")?.as_deref(),
                    Some("allow")
                );

                upsert_tool_approval_policy(conn, "builtin__echo", "deny")?;
                assert_eq!(
                    find_tool_approval_policy(conn, "builtin__echo")?.as_deref(),
                    Some("deny")
                );

                delete_tool_approval_policy(conn, "builtin__echo")?;
                assert!(find_tool_approval_policy(conn, "builtin__echo")?.is_none());
                Ok(())
            })
            .expect("审批规则读写失败");
    }

    #[test]
    fn invalid_policy_is_rejected() {
        let database = setup();
        database
            .with_conn(|conn| {
                assert!(matches!(
                    upsert_tool_approval_policy(conn, "builtin__echo", "always"),
                    Err(AppError::InvalidInput(_))
                ));
                assert!(find_tool_approval_policy(conn, "builtin__echo")?.is_none());
                Ok(())
            })
            .expect("非法策略校验失败");
    }
}
