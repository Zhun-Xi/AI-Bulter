//! 插件目录仓储。`plugins` 表是内置插件（启用状态/系统标记）与外部 MCP 插件的唯一权威存储。
//!
//! 内置插件的展示名称/描述/版本/内置 provider 由代码 manifest 在读取视图中覆盖；
//! 本层纯 SQL，不依赖插件契约，避免 store → plugin 的反向依赖。

use rusqlite::{Connection, OptionalExtension, Row, params};

use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginRow {
    pub id: String,
    pub name: String,
    pub description: String,
    pub version: String,
    /// `builtin` 或 `mcp`
    pub source: String,
    pub enabled: bool,
    pub is_system: bool,
    pub mcp_transport_json: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    /// 模型可见工具名的命名空间（`mcp__<server_name>__<tool>`）；内置条目为 `None`。
    pub server_name: Option<String>,
    /// `eager` 直接进本轮 tools 段；`on-demand` 只登记为 Deferred。
    pub tool_loading: String,
    /// 单次工具调用超时；`None` 沿用代码默认值。
    pub tool_timeout_ms: Option<i64>,
    /// 建立连接与首次拉目录的总超时；`None` 沿用代码默认值。
    pub startup_timeout_ms: Option<i64>,
}

const PLUGIN_COLUMNS: &str = "id, name, description, version, source, enabled, is_system, \
                              mcp_transport_json, created_at, updated_at, \
                              server_name, tool_loading, tool_timeout_ms, startup_timeout_ms";

fn map_row(row: &Row<'_>) -> rusqlite::Result<PluginRow> {
    Ok(PluginRow {
        id: row.get(0)?,
        name: row.get(1)?,
        description: row.get(2)?,
        version: row.get(3)?,
        source: row.get(4)?,
        enabled: row.get::<_, i64>(5)? != 0,
        is_system: row.get::<_, i64>(6)? != 0,
        mcp_transport_json: row.get(7)?,
        created_at: row.get(8)?,
        updated_at: row.get(9)?,
        server_name: row.get(10)?,
        tool_loading: row.get(11)?,
        tool_timeout_ms: row.get(12)?,
        startup_timeout_ms: row.get(13)?,
    })
}

/// 列表顺序：内置插件在前，其后外部 MCP 插件；同类按创建时间、id 稳定排序。
pub fn list_plugin_rows(conn: &Connection) -> AppResult<Vec<PluginRow>> {
    let sql = format!(
        "SELECT {PLUGIN_COLUMNS} FROM plugins \
         ORDER BY CASE source WHEN 'builtin' THEN 0 ELSE 1 END, created_at ASC, id ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], map_row)?;
    let mut plugins = Vec::new();
    for row in rows {
        plugins.push(row?);
    }
    Ok(plugins)
}

pub fn find_plugin_row(conn: &Connection, plugin_id: &str) -> AppResult<Option<PluginRow>> {
    let sql = format!("SELECT {PLUGIN_COLUMNS} FROM plugins WHERE id = ?1");
    Ok(conn.query_row(&sql, [plugin_id], map_row).optional()?)
}

pub fn insert_plugin_row(conn: &Connection, row: &PluginRow) -> AppResult<()> {
    conn.execute(
        "INSERT INTO plugins \
         (id, name, description, version, source, enabled, is_system, mcp_transport_json, \
          created_at, updated_at, server_name, tool_loading, tool_timeout_ms, startup_timeout_ms) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
        params![
            row.id,
            row.name,
            row.description,
            row.version,
            row.source,
            if row.enabled { 1_i64 } else { 0_i64 },
            if row.is_system { 1_i64 } else { 0_i64 },
            row.mcp_transport_json,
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

/// 更新可编辑字段；`id`、`source`、`is_system`、`created_at` 不可通过这些入口改写。
pub fn update_plugin_row(conn: &Connection, row: &PluginRow) -> AppResult<()> {
    let affected = conn.execute(
        "UPDATE plugins \
         SET name = ?2, description = ?3, version = ?4, mcp_transport_json = ?5, \
             enabled = ?6, updated_at = ?7, server_name = ?8, tool_loading = ?9, \
             tool_timeout_ms = ?10, startup_timeout_ms = ?11 \
         WHERE id = ?1",
        params![
            row.id,
            row.name,
            row.description,
            row.version,
            row.mcp_transport_json,
            if row.enabled { 1_i64 } else { 0_i64 },
            row.updated_at,
            row.server_name,
            row.tool_loading,
            row.tool_timeout_ms,
            row.startup_timeout_ms
        ],
    )?;
    if affected == 0 {
        return Err(AppError::NotFound(format!("插件 {} 不存在", row.id)));
    }
    Ok(())
}

pub fn delete_plugin_row(conn: &Connection, plugin_id: &str) -> AppResult<()> {
    let affected = conn.execute("DELETE FROM plugins WHERE id = ?1", [plugin_id])?;
    if affected == 0 {
        return Err(AppError::NotFound(format!("插件 {plugin_id} 不存在")));
    }
    Ok(())
}

pub fn set_plugin_enabled(conn: &Connection, plugin_id: &str, enabled: bool) -> AppResult<()> {
    let affected = conn.execute(
        "UPDATE plugins SET enabled = ?2, updated_at = ?3 WHERE id = ?1",
        params![
            plugin_id,
            if enabled { 1_i64 } else { 0_i64 },
            crate::session::now_millis()
        ],
    )?;
    if affected == 0 {
        return Err(AppError::NotFound(format!("插件 {plugin_id} 不存在")));
    }
    Ok(())
}

/// 确保系统插件始终为 `source=builtin`、`is_system=1`、`enabled=1`。
pub fn ensure_plugin_system_enabled(
    conn: &Connection,
    plugin_id: &str,
    updated_at: i64,
) -> AppResult<()> {
    let affected = conn.execute(
        "UPDATE plugins SET source = 'builtin', is_system = 1, enabled = 1, updated_at = ?2 \
         WHERE id = ?1 AND (source != 'builtin' OR is_system != 1 OR enabled != 1)",
        params![plugin_id, updated_at],
    )?;
    if affected == 0 {
        // 要么行不存在，要么本来就是目标状态；区分是否存在，不存在时返回 NotFound。
        let exists: i64 = conn.query_row(
            "SELECT COUNT(*) FROM plugins WHERE id = ?1",
            [plugin_id],
            |row| row.get(0),
        )?;
        if exists == 0 {
            return Err(AppError::NotFound(format!("插件 {plugin_id} 不存在")));
        }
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

    fn sample_row(id: &str, source: &str, updated_at: i64) -> PluginRow {
        PluginRow {
            id: id.to_string(),
            name: format!("插件-{id}"),
            description: "测试描述".into(),
            version: "1.2.3".into(),
            source: source.to_string(),
            enabled: false,
            is_system: false,
            mcp_transport_json: Some(
                "{\"kind\":\"http\",\"url\":\"https://example.com/mcp\"}".into(),
            ),
            created_at: 1,
            updated_at,
            server_name: Some(format!("name-{id}")),
            tool_loading: "eager".into(),
            tool_timeout_ms: None,
            startup_timeout_ms: None,
        }
    }

    #[test]
    fn insert_list_find_and_delete_plugin() {
        let database = setup();
        database
            .with_conn(|conn| {
                insert_plugin_row(conn, &sample_row("srv-1", "mcp", 10))?;
                insert_plugin_row(conn, &sample_row("srv-2", "mcp", 20))?;

                let plugins = list_plugin_rows(conn)?;
                // 内置插件由迁移预置并排在外部插件之前。
                let ids: Vec<&str> = plugins.iter().map(|plugin| plugin.id.as_str()).collect();
                assert_eq!(
                    ids,
                    [
                        "builtin-echo",
                        "builtin-memory",
                        "builtin-schedule",
                        "builtin-ui",
                        "srv-1",
                        "srv-2"
                    ]
                );

                let found = find_plugin_row(conn, "srv-1")?.expect("插件应存在");
                assert_eq!(found.name, "插件-srv-1");
                assert!(!found.enabled);
                assert_eq!(found.source, "mcp");
                assert!(find_plugin_row(conn, "missing")?.is_none());

                delete_plugin_row(conn, "srv-1")?;
                assert!(find_plugin_row(conn, "srv-1")?.is_none());
                assert!(matches!(
                    delete_plugin_row(conn, "srv-1"),
                    Err(AppError::NotFound(_))
                ));
                Ok(())
            })
            .expect("插件增删查失败");
    }

    #[test]
    fn update_keeps_immutable_fields_and_set_enabled_persists() {
        let database = setup();
        database
            .with_conn(|conn| {
                insert_plugin_row(conn, &sample_row("srv-1", "mcp", 10))?;

                let mut edited = sample_row("srv-1", "mcp", 30);
                edited.name = "改名后的插件".into();
                edited.description = "新描述".into();
                edited.version = "2.0.0".into();
                edited.mcp_transport_json =
                    Some("{\"kind\":\"stdio\",\"command\":\"echo\",\"args\":[],\"env\":[]}".into());
                edited.enabled = true;
                // 调用方传入不同值也不应改动 id/source/is_system/created_at。
                edited.id = "srv-1".into();
                edited.source = "builtin".into();
                edited.is_system = true;
                edited.created_at = 999;
                update_plugin_row(conn, &edited)?;

                let stored = find_plugin_row(conn, "srv-1")?.expect("插件应存在");
                assert_eq!(stored.name, "改名后的插件");
                assert_eq!(stored.description, "新描述");
                assert_eq!(stored.version, "2.0.0");
                assert_eq!(
                    stored.mcp_transport_json.as_deref(),
                    Some("{\"kind\":\"stdio\",\"command\":\"echo\",\"args\":[],\"env\":[]}")
                );
                assert!(stored.enabled);
                assert_eq!(stored.created_at, 1, "created_at 不应被更新");
                assert_eq!(stored.source, "mcp", "source 不应被更新");
                assert!(!stored.is_system, "is_system 不应被更新");
                assert_eq!(stored.updated_at, 30);

                set_plugin_enabled(conn, "srv-1", false)?;
                let stored = find_plugin_row(conn, "srv-1")?.expect("插件应存在");
                assert!(!stored.enabled);
                Ok(())
            })
            .expect("插件更新失败");
    }

    #[test]
    fn update_and_enable_unknown_plugin_report_not_found() {
        let database = setup();
        database
            .with_conn(|conn| {
                assert!(matches!(
                    update_plugin_row(conn, &sample_row("missing", "mcp", 10)),
                    Err(AppError::NotFound(_))
                ));
                assert!(matches!(
                    set_plugin_enabled(conn, "missing", true),
                    Err(AppError::NotFound(_))
                ));
                assert!(matches!(
                    ensure_plugin_system_enabled(conn, "missing", 10),
                    Err(AppError::NotFound(_))
                ));
                Ok(())
            })
            .expect("未知插件校验失败");
    }

    #[test]
    fn system_plugin_ensuring_only_updates_when_needed() {
        let database = setup();
        database
            .with_conn(|conn| {
                conn.execute("UPDATE plugins SET enabled = 0 WHERE id = 'builtin-ui'", [])?;
                ensure_plugin_system_enabled(conn, "builtin-ui", 123)?;
                let row = find_plugin_row(conn, "builtin-ui")?.expect("系统插件应存在");
                assert!(row.enabled);
                assert!(row.is_system);
                assert_eq!(row.source, "builtin");
                assert_eq!(row.updated_at, 123);

                ensure_plugin_system_enabled(conn, "builtin-ui", 456)?;
                let row = find_plugin_row(conn, "builtin-ui")?.expect("系统插件应存在");
                assert_eq!(row.updated_at, 123, "已是目标状态时不应更新时间");
                Ok(())
            })
            .expect("系统插件校正失败");
    }

    #[test]
    fn invalid_source_is_rejected_by_check_constraint() {
        let database = setup();
        database
            .with_conn(|conn| {
                let mut bad = sample_row("bad", "other", 10);
                bad.id = "bad".into();
                assert!(insert_plugin_row(conn, &bad).is_err());
                Ok(())
            })
            .expect("CHECK 约束校验失败");
    }
}
