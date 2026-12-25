//! 基于 `PRAGMA user_version` 的顺序迁移。每次只追加脚本，不改已发布脚本。

use rusqlite::Connection;

use crate::error::AppResult;

pub const LATEST_SCHEMA_VERSION: i32 = 20;

const MIGRATIONS: &[(i32, &str)] = &[
    (1, include_str!("../../migrations/0001_init.sql")),
    (
        2,
        include_str!("../../migrations/0002_add_node_status_check.sql"),
    ),
    (3, include_str!("../../migrations/0003_agent_core.sql")),
    (
        4,
        include_str!("../../migrations/0004_folders_and_attachments.sql"),
    ),
    (
        5,
        include_str!("../../migrations/0005_reasoning_and_extra_params.sql"),
    ),
    (
        6,
        include_str!("../../migrations/0006_node_reasoning_content.sql"),
    ),
    (
        7,
        include_str!("../../migrations/0007_model_config_models.sql"),
    ),
    (
        8,
        include_str!("../../migrations/0008_model_settings.sql"),
    ),
    (9, include_str!("../../migrations/0009_memory.sql")),
    (
        10,
        include_str!("../../migrations/0010_memory_history_events.sql"),
    ),
    (11, include_str!("../../migrations/0011_api_format.sql")),
    (
        12,
        include_str!("../../migrations/0012_schedule.sql"),
    ),
    (
        13,
        include_str!("../../migrations/0013_chat_process_and_blocks.sql"),
    ),
    (
        14,
        include_str!("../../migrations/0014_model_metadata_cache.sql"),
    ),
    (
        15,
        include_str!("../../migrations/0015_model_config_provider_fields.sql"),
    ),
    (
        16,
        include_str!("../../migrations/0016_model_metadata_dialect.sql"),
    ),
    (17, include_str!("../../migrations/0017_plugins.sql")),
    (
        18,
        include_str!("../../migrations/0018_history_round_links.sql"),
    ),
    (
        19,
        include_str!("../../migrations/0019_plugin_server_identity.sql"),
    ),
    (
        20,
        include_str!("../../migrations/0020_conversation_title_source.sql"),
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
                    "plugins",
                    "tool_approval_rules",
                    "conversation_folders",
                    "history_round_links",
                ] {
                    assert!(table_exists(conn, table), "表 {table} 不存在");
                }
                for index in [
                    "idx_history_round_links_order",
                    "idx_history_round_links_conversation",
                ] {
                    assert!(index_exists(conn, index), "索引 {index} 不存在");
                }
                assert!(
                    !table_exists(conn, "mcp_servers"),
                    "旧表 mcp_servers 应在 0017 迁移后删除"
                );

                // 内置 Echo 随迁移预置且默认停用；传输/provider 语义保留。
                let (source, mcp_transport_json, enabled, is_system): (
                    String,
                    Option<String>,
                    i64,
                    i64,
                ) = conn.query_row(
                    "SELECT source, mcp_transport_json, enabled, is_system \
                     FROM plugins WHERE id = 'builtin-echo'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )?;
                assert_eq!(source, "builtin");
                assert_eq!(
                    mcp_transport_json.as_deref(),
                    Some("{\"kind\":\"builtin\",\"provider\":\"echo\"}")
                );
                assert_eq!(enabled, 0, "内置 Echo 默认应停用");
                assert_eq!(is_system, 0);

                // 0009：记忆库表与索引。
                for table in [
                    "memory_evidence",
                    "memories",
                    "memory_evidence_link",
                    "memory_history",
                    "memory_evidence_cleanup",
                ] {
                    assert!(table_exists(conn, table), "表 {table} 不存在");
                }
                for index in [
                    "idx_memory_evidence_prompt",
                    "idx_memories_hash",
                    "idx_memories_status_updated",
                    "idx_memories_category",
                    "idx_memories_source",
                    "idx_memory_evidence_link_evidence",
                    "idx_memory_history_memory",
                    "idx_memory_evidence_cleanup_status",
                ] {
                    assert!(index_exists(conn, index), "索引 {index} 不存在");
                }

                // 内置记忆库随迁移预置且默认启用。
                let (source, mcp_transport_json, enabled, is_system): (
                    String,
                    Option<String>,
                    i64,
                    i64,
                ) = conn.query_row(
                    "SELECT source, mcp_transport_json, enabled, is_system \
                     FROM plugins WHERE id = 'builtin-memory'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )?;
                assert_eq!(source, "builtin");
                assert_eq!(
                    mcp_transport_json.as_deref(),
                    Some("{\"kind\":\"builtin\",\"provider\":\"memory\"}")
                );
                assert_eq!(enabled, 1, "内置记忆库默认应启用");
                assert_eq!(is_system, 0);

                // 内置交互工具为系统插件：始终启用、不可禁用。
                let (source, mcp_transport_json, enabled, is_system): (
                    String,
                    Option<String>,
                    i64,
                    i64,
                ) = conn.query_row(
                    "SELECT source, mcp_transport_json, enabled, is_system \
                     FROM plugins WHERE id = 'builtin-ui'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )?;
                assert_eq!(source, "builtin");
                assert!(mcp_transport_json.is_none());
                assert_eq!(enabled, 1, "内置交互工具默认应启用");
                assert_eq!(is_system, 1, "内置交互工具应为系统插件");

                // 除 delete_memory 外的五个工具预置 allow，delete_memory 不预置。
                let allowed: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM tool_approval_rules \
                     WHERE policy = 'allow' AND model_name IN ( \
                         'builtin-memory__search_memory', 'builtin-memory__list_memories', \
                         'builtin-memory__search_evidence', 'builtin-memory__add_memory', \
                         'builtin-memory__update_memory')",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(allowed, 5, "应有 5 条记忆工具审批规则");
                let delete_rule: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM tool_approval_rules \
                     WHERE model_name = 'builtin-memory__delete_memory'",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(delete_rule, 0, "delete_memory 不应预置审批规则");

                // 0012：日程表与索引。
                assert!(table_exists(conn, "schedules"), "表 schedules 不存在");
                for index in ["idx_schedules_kind", "idx_schedules_start"] {
                    assert!(index_exists(conn, index), "索引 {index} 不存在");
                }

                // 内置日程随迁移预置且默认启用；除 delete_schedule 外 5 条 allow。
                let (source, mcp_transport_json, enabled, is_system): (
                    String,
                    Option<String>,
                    i64,
                    i64,
                ) = conn.query_row(
                    "SELECT source, mcp_transport_json, enabled, is_system \
                     FROM plugins WHERE id = 'builtin-schedule'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )?;
                assert_eq!(source, "builtin");
                assert_eq!(
                    mcp_transport_json.as_deref(),
                    Some("{\"kind\":\"builtin\",\"provider\":\"schedule\"}")
                );
                assert_eq!(enabled, 1, "内置日程默认应启用");
                assert_eq!(is_system, 0);
                let schedule_allowed: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM tool_approval_rules \
                     WHERE policy = 'allow' AND model_name IN ( \
                         'builtin-schedule__search_schedules', \
                         'builtin-schedule__list_schedule_occurrences', \
                         'builtin-schedule__add_schedule', \
                         'builtin-schedule__update_schedule', \
                         'builtin-schedule__set_schedule_status')",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(schedule_allowed, 5, "应有 5 条日程工具审批规则");
                let schedule_delete_rule: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM tool_approval_rules \
                     WHERE model_name = 'builtin-schedule__delete_schedule'",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(schedule_delete_rule, 0, "delete_schedule 不应预置审批规则");

                // 旧配置行拿到新列的默认上下文窗口。
                conn.execute(
                    "INSERT INTO model_configs (id, name, base_url, model, created_at, updated_at) \
                     VALUES ('cfg1', '配置', 'https://api.example.com/v1', 'test-model', 1, 1)",
                    [],
                )?;
                let context_window: i64 = conn.query_row(
                    "SELECT context_window FROM model_configs WHERE id = 'cfg1'",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(context_window, 65536);
                Ok(())
            })
            .expect("迁移执行失败");
    }

    #[test]
    fn migration_0007_backfills_models_for_existing_configs() {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| {
                // 模拟已发布的 v6 库：只执行到 0006，版本停在 6。
                for (version, sql) in MIGRATIONS.iter().take(6) {
                    conn.execute_batch(sql)?;
                    conn.pragma_update(None, "user_version", *version)?;
                }
                conn.execute(
                    "INSERT INTO model_configs (id, name, base_url, model, created_at, updated_at) \
                     VALUES ('cfg1', '旧配置', 'https://api.example.com/v1', 'old-model', 1, 1)",
                    [],
                )?;

                run_migrations(conn)?;

                let models: String = conn.query_row(
                    "SELECT models FROM model_configs WHERE id = 'cfg1'",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(models, r#"["old-model"]"#);
                Ok(())
            })
            .expect("v6 库升级失败");
    }

    #[test]
    fn migration_0008_adds_empty_model_settings_for_existing_configs() {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| {
                // 模拟已发布的 v7 库：只执行到 0007，版本停在 7。
                for (version, sql) in MIGRATIONS.iter().take(7) {
                    conn.execute_batch(sql)?;
                    conn.pragma_update(None, "user_version", *version)?;
                }
                conn.execute(
                    "INSERT INTO model_configs \
                     (id, name, base_url, model, models, created_at, updated_at) \
                     VALUES ('cfg1', '旧配置', 'https://api.example.com/v1', 'old-model', \
                             '[\"old-model\"]', 1, 1)",
                    [],
                )?;

                run_migrations(conn)?;

                let (model_settings, models): (String, String) = conn.query_row(
                    "SELECT model_settings, models FROM model_configs WHERE id = 'cfg1'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                // 空设置表示继承厂商默认且支持思考，旧配置行为不变。
                assert_eq!(model_settings, "{}");
                assert_eq!(models, r#"["old-model"]"#);
                Ok(())
            })
            .expect("v7 库升级失败");
    }

    #[test]
    fn migration_0010_allows_archive_restore_events_and_keeps_rows() {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| {
                // 模拟 v9 库：只执行到 0009，并预置一条旧事件历史。
                for (version, sql) in MIGRATIONS.iter().take(9) {
                    conn.execute_batch(sql)?;
                    conn.pragma_update(None, "user_version", *version)?;
                }
                conn.execute(
                    "INSERT INTO memory_history \
                     (id, memory_id, event, old_content, new_content, source, created_at) \
                     VALUES ('h1', 'm1', 'ADD', NULL, '用户对花生过敏', 'manual', 1)",
                    [],
                )?;

                run_migrations(conn)?;

                // 旧数据原样保留。
                let (event, new_content): (String, String) = conn.query_row(
                    "SELECT event, new_content FROM memory_history WHERE id = 'h1'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                assert_eq!(event, "ADD");
                assert_eq!(new_content, "用户对花生过敏");

                // 新事件值被接受。
                for event in ["ARCHIVE", "RESTORE"] {
                    conn.execute(
                        "INSERT INTO memory_history \
                         (id, memory_id, event, old_content, new_content, source, created_at) \
                         VALUES (?1, 'm1', ?2, '用户对花生过敏', '用户对花生过敏', 'manual', 2)",
                        rusqlite::params![format!("h-{event}"), event],
                    )?;
                }

                // 未知事件仍被 CHECK 拒绝。
                let rejected = conn.execute(
                    "INSERT INTO memory_history \
                     (id, memory_id, event, old_content, new_content, source, created_at) \
                     VALUES ('h-bad', 'm1', 'UNKNOWN', NULL, NULL, NULL, 3)",
                    [],
                );
                assert!(rejected.is_err(), "未知事件应被 CHECK 拒绝");

                // 重建后索引仍在。
                let index_exists: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='index' \
                     AND name='idx_memory_history_memory'",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(index_exists, 1);
                Ok(())
            })
            .expect("v9 库升级失败");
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

    #[test]
    fn migration_0003_adds_agent_tables_to_v2_database() {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| {
                // 模拟已发布的 v2 库：0001 + 0002，版本停在 2。
                conn.execute_batch(include_str!("../../migrations/0001_init.sql"))?;
                conn.execute_batch(include_str!(
                    "../../migrations/0002_add_node_status_check.sql"
                ))?;
                conn.pragma_update(None, "user_version", 2)?;
                conn.execute(
                    "INSERT INTO model_configs (id, name, base_url, model, created_at, updated_at) \
                     VALUES ('cfg1', '旧配置', 'https://api.example.com/v1', 'old-model', 1, 1)",
                    [],
                )?;

                run_migrations(conn)?;
                run_migrations(conn)?;

                let version: i32 =
                    conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
                assert_eq!(version, LATEST_SCHEMA_VERSION);

                // 原有配置保留，新列取默认值。
                let (name, context_window, dialect, effort, extra): (
                    String,
                    i64,
                    String,
                    String,
                    String,
                ) = conn.query_row(
                    "SELECT name, context_window, reasoning_dialect, reasoning_effort, extra_params \
                     FROM model_configs WHERE id = 'cfg1'",
                    [],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                        ))
                    },
                )?;
                assert_eq!(name, "旧配置");
                assert_eq!(context_window, 65536);
                assert_eq!(dialect, "none");
                assert_eq!(effort, "off");
                assert_eq!(extra, "[]");

                // 重复执行不会重复预置内置 Echo。
                let echo_count: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM plugins WHERE id = 'builtin-echo'",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(echo_count, 1);
                Ok(())
            })
            .expect("v2 库升级失败");
    }

    #[test]
    fn migration_0017_migrates_mcp_servers_to_plugins_preserving_state() {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| {
                // 模拟已发布的 v16 库：执行到 0016，含内置与外部 MCP 条目。
                for (version, sql) in MIGRATIONS.iter().take(16) {
                    conn.execute_batch(sql)?;
                    conn.pragma_update(None, "user_version", *version)?;
                }
                // 修改内置启用状态：Echo 打开、日程停用、记忆保持启用。
                conn.execute("UPDATE mcp_servers SET enabled = 1 WHERE id = 'builtin-echo'", [])?;
                conn.execute(
                    "UPDATE mcp_servers SET enabled = 0 WHERE id = 'builtin-schedule'",
                    [],
                )?;
                conn.execute(
                    "INSERT INTO mcp_servers \
                     (id, name, transport_json, enabled, is_builtin, created_at, updated_at) \
                     VALUES ('srv-http', '远程 HTTP', \
                             '{\"kind\":\"http\",\"url\":\"https://example.com/mcp\",\"headers\":[]}', \
                             1, 0, 111, 222)",
                    [],
                )?;
                conn.execute(
                    "INSERT INTO mcp_servers \
                     (id, name, transport_json, enabled, is_builtin, created_at, updated_at) \
                     VALUES ('srv-stdio', '远程 Stdio', \
                             '{\"kind\":\"stdio\",\"command\":\"npx\",\"args\":[\"-y\",\"server\"],\"env\":[]}', \
                             0, 0, 333, 444)",
                    [],
                )?;

                run_migrations(conn)?;
                run_migrations(conn)?;

                let version: i32 =
                    conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
                assert_eq!(version, LATEST_SCHEMA_VERSION);
                assert!(!table_exists(conn, "mcp_servers"));

                let query_plugin = |id: &str| -> AppResult<(
                    String,
                    String,
                    Option<String>,
                    i64,
                    i64,
                    i64,
                    i64,
                )> {
                    Ok(conn.query_row(
                        "SELECT source, name, mcp_transport_json, enabled, is_system, \
                                created_at, updated_at FROM plugins WHERE id = ?1",
                        [id],
                        |row| {
                            Ok((
                                row.get(0)?,
                                row.get(1)?,
                                row.get(2)?,
                                row.get(3)?,
                                row.get(4)?,
                                row.get(5)?,
                                row.get(6)?,
                            ))
                        },
                    )?)
                };

                let (source, name, transport, enabled, is_system, _, _) =
                    query_plugin("builtin-echo")?;
                assert_eq!(source, "builtin");
                assert_eq!(name, "内置 Echo（联调）");
                assert_eq!(
                    transport.as_deref(),
                    Some("{\"kind\":\"builtin\",\"provider\":\"echo\"}")
                );
                assert_eq!(enabled, 1, "Echo 的启用状态应无损迁移");
                assert_eq!(is_system, 0);

                let (source, _, transport, enabled, _, _, _) = query_plugin("builtin-memory")?;
                assert_eq!(source, "builtin");
                assert_eq!(
                    transport.as_deref(),
                    Some("{\"kind\":\"builtin\",\"provider\":\"memory\"}")
                );
                assert_eq!(enabled, 1);

                let (source, _, transport, enabled, _, _, _) = query_plugin("builtin-schedule")?;
                assert_eq!(source, "builtin");
                assert_eq!(
                    transport.as_deref(),
                    Some("{\"kind\":\"builtin\",\"provider\":\"schedule\"}")
                );
                assert_eq!(enabled, 0, "日程的停用状态应无损迁移");

                let (source, _, transport, enabled, is_system, _, _) = query_plugin("builtin-ui")?;
                assert_eq!(source, "builtin");
                assert!(transport.is_none());
                assert_eq!(enabled, 1);
                assert_eq!(is_system, 1);

                let (source, name, transport, enabled, is_system, created_at, updated_at) =
                    query_plugin("srv-http")?;
                assert_eq!(source, "mcp");
                assert_eq!(name, "远程 HTTP");
                assert_eq!(
                    transport.as_deref(),
                    Some("{\"kind\":\"http\",\"url\":\"https://example.com/mcp\",\"headers\":[]}")
                );
                assert_eq!(enabled, 1);
                assert_eq!(is_system, 0);
                assert_eq!((created_at, updated_at), (111, 222));

                let (source, name, transport, enabled, is_system, created_at, updated_at) =
                    query_plugin("srv-stdio")?;
                assert_eq!(source, "mcp");
                assert_eq!(name, "远程 Stdio");
                assert_eq!(
                    transport.as_deref(),
                    Some(
                        "{\"kind\":\"stdio\",\"command\":\"npx\",\"args\":[\"-y\",\"server\"],\"env\":[]}"
                    )
                );
                assert_eq!(enabled, 0);
                assert_eq!(is_system, 0);
                assert_eq!((created_at, updated_at), (333, 444));
                Ok(())
            })
            .expect("v16 库升级失败");
    }

    #[test]
    fn migration_0017_reinserts_missing_builtin_rows() {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| {
                for (version, sql) in MIGRATIONS.iter().take(16) {
                    conn.execute_batch(sql)?;
                    conn.pragma_update(None, "user_version", *version)?;
                }
                conn.execute("DELETE FROM mcp_servers WHERE id = 'builtin-echo'", [])?;
                conn.execute("DELETE FROM mcp_servers WHERE id = 'builtin-memory'", [])?;
                conn.execute("DELETE FROM mcp_servers WHERE id = 'builtin-schedule'", [])?;

                run_migrations(conn)?;

                let counts: Vec<(String, i64, i64, String)> = {
                    let mut stmt = conn.prepare(
                        "SELECT id, enabled, is_system, COALESCE(mcp_transport_json, '') \
                         FROM plugins WHERE source = 'builtin' ORDER BY id",
                    )?;
                    let rows = stmt.query_map([], |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, i64>(1)?,
                            row.get::<_, i64>(2)?,
                            row.get::<_, String>(3)?,
                        ))
                    })?;
                    let mut out = Vec::new();
                    for row in rows {
                        out.push(row?);
                    }
                    out
                };
                assert_eq!(counts.len(), 4);
                assert_eq!(counts[0].0, "builtin-echo");
                assert_eq!(counts[0].1, 0, "补齐的 Echo 默认停用");
                assert_eq!(
                    counts[0].3,
                    "{\"kind\":\"builtin\",\"provider\":\"echo\"}"
                );
                assert_eq!(counts[1].0, "builtin-memory");
                assert_eq!(counts[1].1, 1);
                assert_eq!(counts[2].0, "builtin-schedule");
                assert_eq!(counts[2].1, 1);
                assert_eq!(counts[3].0, "builtin-ui");
                assert_eq!(counts[3].1, 1);
                assert_eq!(counts[3].2, 1);
                Ok(())
            })
            .expect("极老库补齐失败");
    }

    #[test]
    fn migration_0018_upgrades_v17_database_and_history_bootstrap_backfills() {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| {
                // 模拟已发布的 v17 库：执行到 0017，版本停在 17，并已有会话与节点。
                for (version, sql) in MIGRATIONS.iter().take(17) {
                    conn.execute_batch(sql)?;
                    conn.pragma_update(None, "user_version", *version)?;
                }
                conn.execute(
                    "INSERT INTO conversations \
                        (id, title, is_pinned, active_node_id, created_at, updated_at, last_message_at) \
                     VALUES ('c1', '旧会话', 0, 'a1', 1, 1, 1)",
                    [],
                )?;
                conn.execute(
                    "INSERT INTO conversation_nodes \
                        (id, conversation_id, parent_id, role, content, status, created_at, updated_at, seq) \
                     VALUES ('u1', 'c1', NULL, 'user', '你好', 'complete', 10, 10, 1)",
                    [],
                )?;
                conn.execute(
                    "INSERT INTO conversation_nodes \
                        (id, conversation_id, parent_id, role, content, status, created_at, updated_at, seq) \
                     VALUES ('a1', 'c1', 'u1', 'assistant', '回复', 'complete', 11, 11, 1)",
                    [],
                )?;

                run_migrations(conn)?;
                run_migrations(conn)?;

                let version: i32 =
                    conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
                assert_eq!(version, LATEST_SCHEMA_VERSION);
                assert!(table_exists(conn, "history_round_links"));
                assert!(index_exists(conn, "idx_history_round_links_order"));
                assert!(index_exists(conn, "idx_history_round_links_conversation"));

                // SQL 迁移只建表，不依赖 SQL 回填；启动维护负责回填。
                let before: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM history_round_links",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(before, 0);

                let bootstrapped = crate::history::index::ensure_bootstrapped(conn)?;
                assert!(bootstrapped, "首次启动应执行回填");
                let (user_node_id, conversation_id, sort_at): (String, String, i64) =
                    conn.query_row(
                        "SELECT user_node_id, conversation_id, sort_at FROM history_round_links",
                        [],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                    )?;
                assert_eq!(user_node_id, "u1");
                assert_eq!(conversation_id, "c1");
                assert_eq!(sort_at, 10);
                assert_eq!(
                    crate::store::settings_store::get_setting(
                        conn,
                        crate::history::index::HISTORY_INDEX_VERSION_KEY
                    )?
                    .as_deref(),
                    Some("1")
                );
                Ok(())
            })
            .expect("v17 库升级失败");
    }
}
