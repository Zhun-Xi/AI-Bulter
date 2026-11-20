//! SQLite 连接持有者。连接由 `Mutex` 包裹，仓储函数通过 `with_conn` 串行访问。
//!
//! 注意：绝不能在 `.await` 期间持有这里返回的连接守卫（`MutexGuard`）。

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use rusqlite::Connection;

use crate::error::{AppError, AppResult};

pub struct Database {
    conn: Mutex<Connection>,
}

impl Database {
    pub fn open(path: &Path) -> AppResult<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let database = Self {
            conn: Mutex::new(Connection::open(path)?),
        };
        database.apply_pragmas()?;
        Ok(database)
    }

    pub fn open_in_memory() -> AppResult<Self> {
        let database = Self {
            conn: Mutex::new(Connection::open_in_memory()?),
        };
        database.apply_pragmas()?;
        Ok(database)
    }

    pub fn with_conn<T>(
        &self,
        action: impl FnOnce(&mut Connection) -> AppResult<T>,
    ) -> AppResult<T> {
        let mut guard = self.lock_conn()?;
        action(&mut guard)
    }

    fn apply_pragmas(&self) -> AppResult<()> {
        let guard = self.lock_conn()?;
        guard.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
        )?;
        Ok(())
    }

    fn lock_conn(&self) -> AppResult<MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|_| AppError::Internal("数据库连接锁已中毒".into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn in_memory_database_enables_foreign_keys() {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| {
                let enabled: i64 =
                    conn.pragma_query_value(None, "foreign_keys", |row| row.get(0))?;
                assert_eq!(enabled, 1);
                Ok(())
            })
            .expect("查询 PRAGMA 失败");
    }
}
