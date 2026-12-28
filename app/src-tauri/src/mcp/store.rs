//! MCP 自有配置仓储（McpManager 自管）：读写 `mcp_server_configs.transport_json`。
//!
//! 通用工具集启停/命名空间/超时来自 `plugins` 抽象工具集表（`plugin_store`），
//! 本模块把两者拼成 `McpServerRow` 供 `McpManager` 内部连接使用；组装器不直接读它。

use rusqlite::{Connection, OptionalExtension, params};

use crate::error::AppResult;
use crate::mcp::config::McpServerRow;
use crate::store::plugin_store;

fn row_from_parts(entry: plugin_store::PluginRow, transport_json: String) -> McpServerRow {
    McpServerRow {
        id: entry.id,
        name: entry.name,
        transport_json,
        enabled: entry.enabled,
        is_builtin: false,
        created_at: entry.created_at,
        updated_at: entry.updated_at,
        server_name: entry.server_name,
        tool_loading: entry.tool_loading,
        tool_timeout_ms: entry.tool_timeout_ms,
        startup_timeout_ms: entry.startup_timeout_ms,
    }
}

pub fn find_transport_json(conn: &Connection, toolset_id: &str) -> AppResult<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT transport_json FROM mcp_server_configs WHERE toolset_id = ?1",
            [toolset_id],
            |row| row.get(0),
        )
        .optional()?)
}

/// 按工具集 id 取 MCP 配置（只针对 `source = 'mcp'` 的条目）。
pub fn find_mcp_server_row(conn: &Connection, toolset_id: &str) -> AppResult<Option<McpServerRow>> {
    let Some(entry) = plugin_store::find_plugin_row(conn, toolset_id)? else {
        return Ok(None);
    };
    if entry.source != "mcp" {
        return Ok(None);
    }
    let Some(transport_json) = find_transport_json(conn, toolset_id)? else {
        return Ok(None);
    };
    Ok(Some(row_from_parts(entry, transport_json)))
}

/// 列出全部外部 MCP 服务器条目（不含脚本与内置工具集）。
pub fn list_mcp_server_rows(conn: &Connection) -> AppResult<Vec<McpServerRow>> {
    let mut stmt = conn.prepare(
        "SELECT toolset_id, transport_json FROM mcp_server_configs ORDER BY toolset_id ASC",
    )?;
    let pairs: Vec<(String, String)> = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);

    let mut result = Vec::new();
    for (toolset_id, transport_json) in pairs {
        if let Some(entry) = plugin_store::find_plugin_row(conn, &toolset_id)?
            && entry.source == "mcp"
        {
            result.push(row_from_parts(entry, transport_json));
        }
    }
    result.sort_by(|a, b| {
        a.created_at
            .cmp(&b.created_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(result)
}

pub fn insert_mcp_server_row(conn: &Connection, row: &McpServerRow) -> AppResult<()> {
    let now = crate::session::now_millis();
    conn.execute(
        "INSERT INTO mcp_server_configs (toolset_id, transport_json) VALUES (?1, ?2) \
         ON CONFLICT(toolset_id) DO UPDATE SET transport_json = excluded.transport_json",
        params![row.id, row.transport_json],
    )?;
    let exists = plugin_store::find_plugin_row(conn, &row.id)?.is_some();
    if !exists {
        conn.execute(
            "INSERT INTO plugins (id, name, description, version, source, enabled, is_system, \
             created_at, updated_at, server_name, tool_loading, tool_timeout_ms, startup_timeout_ms) \
             VALUES (?1, ?2, '', '1.0.0', 'mcp', ?3, 0, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                row.id,
                row.name,
                if row.enabled { 1_i64 } else { 0_i64 },
                if row.created_at > 0 { row.created_at } else { now },
                now,
                row.server_name,
                row.tool_loading,
                row.tool_timeout_ms,
                row.startup_timeout_ms
            ],
        )?;
    }
    Ok(())
}

/// 仅写入连接参数到自有配置表，不动 `plugins` 抽象条目。
pub fn upsert_transport_json(conn: &Connection, toolset_id: &str, transport_json: &str) -> AppResult<()> {
    conn.execute(
        "INSERT INTO mcp_server_configs (toolset_id, transport_json) VALUES (?1, ?2)          ON CONFLICT(toolset_id) DO UPDATE SET transport_json = excluded.transport_json",
        params![toolset_id, transport_json],
    )?;
    Ok(())
}

pub fn delete_mcp_server_row(conn: &Connection, toolset_id: &str) -> AppResult<()> {
    conn.execute(
        "DELETE FROM mcp_server_configs WHERE toolset_id = ?1",
        params![toolset_id],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::db::Database;
    use crate::store::migration;

    #[test]
    fn transport_configs_live_in_own_table() {
        let db = Database::open_in_memory().expect("内存库");
        db.with_conn(|conn| {
            migration::run_migrations(conn)?;
            let row = McpServerRow {
                id: "srv-http".into(),
                name: "远程".into(),
                transport_json: "{\"kind\":\"http\",\"url\":\"https://example.com/mcp\"}".into(),
                enabled: true,
                is_builtin: false,
                created_at: 10,
                updated_at: 10,
                server_name: Some("remote".into()),
                tool_loading: "eager".into(),
                tool_timeout_ms: None,
                startup_timeout_ms: None,
            };
            insert_mcp_server_row(conn, &row)?;
            let found = find_mcp_server_row(conn, "srv-http")?.expect("应查到");
            assert_eq!(found.transport_json, row.transport_json);
            assert_eq!(found.name, "远程");
            assert_eq!(list_mcp_server_rows(conn)?.len(), 1);
            // 内置条目不在 MCP 连接配置列表里。
            assert!(find_mcp_server_row(conn, "builtin-memory")?.is_none());
            delete_mcp_server_row(conn, "srv-http")?;
            assert!(find_mcp_server_row(conn, "srv-http")?.is_none());
            Ok(())
        })
        .expect("测试执行成功");
    }
}
