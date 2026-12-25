//! MCP 服务器配置仓储（工具层兼容适配）：底层统一读写 `plugins` 单一权威表。
//!
//! 远端工具层（`mcp::config`、`mcp::manager`、`tools::dispatch`、`tools::external`、
//! `agent::tool_assembly`）按 `mcp_servers` 时代的行形状工作；本地插件层把存储
//! 收归 `plugins` 表后，本模块提供同样的 `McpServerRow` 读写接口作为薄适配，
//! 不再维护第二套存储。内置 UI 等无 MCP 传输配置的条目不属于服务器，不在此列出。

use rusqlite::{Connection, OptionalExtension, Row, params};

use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpServerRow {
    pub id: String,
    pub name: String,
    pub transport_json: String,
    pub enabled: bool,
    pub is_builtin: bool,
    pub created_at: i64,
    pub updated_at: i64,
    /// 模型可见工具名的命名空间；`None` 时回退到 `id`（内置行保持 `None`）。
    pub server_name: Option<String>,
    /// `eager` 直接进本轮 tools 段；`on-demand` 只登记为 Deferred。
    pub tool_loading: String,
    /// 单次工具调用超时；`None` 沿用代码默认值。
    pub tool_timeout_ms: Option<i64>,
    /// 建立连接与首次拉目录的总超时；`None` 沿用代码默认值。
    pub startup_timeout_ms: Option<i64>,
}

const SERVER_COLUMNS: &str = "id, name, COALESCE(mcp_transport_json, '') AS transport_json, \
     enabled, source = 'builtin' AS is_builtin, created_at, updated_at, \
     server_name, tool_loading, tool_timeout_ms, startup_timeout_ms";

fn map_row(row: &Row<'_>) -> rusqlite::Result<McpServerRow> {
    Ok(McpServerRow {
        id: row.get(0)?,
        name: row.get(1)?,
        transport_json: row.get(2)?,
        enabled: row.get::<_, i64>(3)? != 0,
        is_builtin: row.get::<_, i64>(4)? != 0,
        created_at: row.get(5)?,
        updated_at: row.get(6)?,
        server_name: row.get(7)?,
        tool_loading: row.get(8)?,
        tool_timeout_ms: row.get(9)?,
        startup_timeout_ms: row.get(10)?,
    })
}

pub fn list_mcp_server_rows(conn: &Connection) -> AppResult<Vec<McpServerRow>> {
    let sql = format!(
        "SELECT {SERVER_COLUMNS} FROM plugins WHERE mcp_transport_json IS NOT NULL \
         ORDER BY CASE WHEN source = 'builtin' THEN 0 ELSE 1 END, created_at ASC, id ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], map_row)?;
    let mut servers = Vec::new();
    for row in rows {
        servers.push(row?);
    }
    Ok(servers)
}

pub fn find_mcp_server_row(conn: &Connection, server_id: &str) -> AppResult<Option<McpServerRow>> {
    let sql = format!(
        "SELECT {SERVER_COLUMNS} FROM plugins \
         WHERE id = ?1 AND mcp_transport_json IS NOT NULL"
    );
    Ok(conn.query_row(&sql, [server_id], map_row).optional()?)
}

pub fn insert_mcp_server_row(conn: &Connection, row: &McpServerRow) -> AppResult<()> {
    conn.execute(
        "INSERT INTO plugins \
         (id, name, description, version, source, enabled, is_system, mcp_transport_json, \
          created_at, updated_at, server_name, tool_loading, tool_timeout_ms, startup_timeout_ms) \
         VALUES (?1, ?2, '', '1.0.0', ?3, ?4, 0, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            row.id,
            row.name,
            if row.is_builtin { "builtin" } else { "mcp" },
            if row.enabled { 1_i64 } else { 0_i64 },
            row.transport_json,
            row.created_at,
            row.updated_at,
            row.server_name,
            row.tool_loading,
            row.tool_timeout_ms,
            row.startup_timeout_ms
        ],
    )?;
    Ok(())
}

/// 只更新可编辑字段；`id`、`created_at`、`source`、`is_system` 保持不变。
pub fn update_mcp_server_row(conn: &Connection, row: &McpServerRow) -> AppResult<()> {
    let affected = conn.execute(
        "UPDATE plugins \
         SET name = ?2, mcp_transport_json = ?3, enabled = ?4, updated_at = ?5, \
             server_name = ?6, tool_loading = ?7, tool_timeout_ms = ?8, startup_timeout_ms = ?9 \
         WHERE id = ?1",
        params![
            row.id,
            row.name,
            row.transport_json,
            if row.enabled { 1_i64 } else { 0_i64 },
            row.updated_at,
            row.server_name,
            row.tool_loading,
            row.tool_timeout_ms,
            row.startup_timeout_ms
        ],
    )?;
    if affected == 0 {
        return Err(AppError::NotFound(format!("MCP 服务器 {} 不存在", row.id)));
    }
    Ok(())
}

pub fn delete_mcp_server_row(conn: &Connection, server_id: &str) -> AppResult<()> {
    let affected = conn.execute("DELETE FROM plugins WHERE id = ?1", [server_id])?;
    if affected == 0 {
        return Err(AppError::NotFound(format!("MCP 服务器 {server_id} 不存在")));
    }
    Ok(())
}

pub fn set_mcp_server_enabled(conn: &Connection, server_id: &str, enabled: bool) -> AppResult<()> {
    let affected = conn.execute(
        "UPDATE plugins SET enabled = ?2, updated_at = ?3 WHERE id = ?1",
        params![
            server_id,
            if enabled { 1_i64 } else { 0_i64 },
            crate::session::now_millis()
        ],
    )?;
    if affected == 0 {
        return Err(AppError::NotFound(format!("MCP 服务器 {server_id} 不存在")));
    }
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

    fn sample_row(id: &str, is_builtin: bool, updated_at: i64) -> McpServerRow {
        McpServerRow {
            id: id.to_string(),
            name: format!("服务器-{id}"),
            transport_json: "{\"kind\":\"http\",\"url\":\"https://example.com/mcp\"}".into(),
            enabled: false,
            is_builtin,
            created_at: 1,
            updated_at,
            server_name: Some(format!("name-{id}")),
            tool_loading: "eager".into(),
            tool_timeout_ms: None,
            startup_timeout_ms: None,
        }
    }

    #[test]
    fn insert_list_find_and_delete_server() {
        let database = setup();
        database
            .with_conn(|conn| {
                insert_mcp_server_row(conn, &sample_row("srv-1", false, 10))?;
                insert_mcp_server_row(conn, &sample_row("srv-2", false, 20))?;

                let servers = list_mcp_server_rows(conn)?;
                // 内置 Echo / 内置记忆库 / 内置日程由迁移预置，且排在最前；
                // 内置交互工具没有 MCP 传输配置，不属于服务器列表。
                let ids: Vec<&str> = servers.iter().map(|server| server.id.as_str()).collect();
                assert_eq!(
                    ids,
                    ["builtin-echo", "builtin-memory", "builtin-schedule", "srv-1", "srv-2"]
                );

                let found = find_mcp_server_row(conn, "srv-1")?.expect("服务器应存在");
                assert_eq!(found.name, "服务器-srv-1");
                assert!(!found.enabled);
                assert!(!found.is_builtin);
                assert!(find_mcp_server_row(conn, "missing")?.is_none());

                delete_mcp_server_row(conn, "srv-1")?;
                assert!(find_mcp_server_row(conn, "srv-1")?.is_none());
                assert!(matches!(
                    delete_mcp_server_row(conn, "srv-1"),
                    Err(AppError::NotFound(_))
                ));
                Ok(())
            })
            .expect("服务器增删查失败");
    }

    #[test]
    fn update_keeps_immutable_fields_and_set_enabled_persists() {
        let database = setup();
        database
            .with_conn(|conn| {
                insert_mcp_server_row(conn, &sample_row("srv-1", false, 10))?;

                let mut edited = sample_row("srv-1", false, 30);
                edited.name = "改名后的服务器".into();
                edited.transport_json = "{\"kind\":\"stdio\",\"command\":\"echo\"}".into();
                edited.enabled = true;
                // 即便调用方传入不同值，也不应改动 id/created_at/is_builtin。
                edited.id = "srv-1".into();
                edited.created_at = 999;
                edited.is_builtin = true;
                update_mcp_server_row(conn, &edited)?;

                let stored = find_mcp_server_row(conn, "srv-1")?.expect("服务器应存在");
                assert_eq!(stored.name, "改名后的服务器");
                assert_eq!(
                    stored.transport_json,
                    "{\"kind\":\"stdio\",\"command\":\"echo\"}"
                );
                assert!(stored.enabled);
                assert_eq!(stored.created_at, 1, "created_at 不应被更新");
                assert!(!stored.is_builtin, "is_builtin 不应被更新");
                assert_eq!(stored.updated_at, 30);

                set_mcp_server_enabled(conn, "srv-1", false)?;
                let stored = find_mcp_server_row(conn, "srv-1")?.expect("服务器应存在");
                assert!(!stored.enabled);
                Ok(())
            })
            .expect("服务器更新失败");
    }

    #[test]
    fn update_and_enable_unknown_server_report_not_found() {
        let database = setup();
        database
            .with_conn(|conn| {
                assert!(matches!(
                    update_mcp_server_row(conn, &sample_row("missing", false, 10)),
                    Err(AppError::NotFound(_))
                ));
                assert!(matches!(
                    set_mcp_server_enabled(conn, "missing", true),
                    Err(AppError::NotFound(_))
                ));
                Ok(())
            })
            .expect("未知服务器校验失败");
    }
}
