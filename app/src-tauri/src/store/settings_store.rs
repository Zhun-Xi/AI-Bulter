//! `app_settings` 键值表读写辅助（主动服务首开记录、历史索引版本等共用）。
//! 值以 TEXT 存储，调用方自行决定是否为 JSON。

use rusqlite::{Connection, OptionalExtension, params};

use crate::error::AppResult;

pub fn get_setting(conn: &Connection, key: &str) -> AppResult<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT value FROM app_settings WHERE key = ?1",
            [key],
            |row| row.get::<_, String>(0),
        )
        .optional()?)
}

pub fn set_setting(conn: &Connection, key: &str, value: &str) -> AppResult<()> {
    conn.execute(
        "INSERT INTO app_settings (key, value, updated_at) VALUES (?1, ?2, ?3) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params![key, value, crate::session::now_millis()],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::db::Database;
    use crate::store::migration;

    #[test]
    fn get_set_and_overwrite_setting() {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| {
                migration::run_migrations(conn)?;
                assert!(get_setting(conn, "proactive.first_home_open_date")?.is_none());
                set_setting(conn, "proactive.first_home_open_date", "2026-12-24")?;
                assert_eq!(
                    get_setting(conn, "proactive.first_home_open_date")?.as_deref(),
                    Some("2026-12-24")
                );
                set_setting(conn, "proactive.first_home_open_date", "2026-12-25")?;
                assert_eq!(
                    get_setting(conn, "proactive.first_home_open_date")?.as_deref(),
                    Some("2026-12-25")
                );
                Ok(())
            })
            .expect("app_settings 读写失败");
    }
}
