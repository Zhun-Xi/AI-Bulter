//! 本轮工具集组装：只读 `plugins` 工具集总表，按来源委托对应管理类拿 `ToolSet`（工具 + 提示词）。
//!
//! 组装器不认各来源的内部实现：工具从哪来、提示词怎么产，全部由各管理类自己封装；
//! 每轮用户消息重建，不做跨轮缓存，单个工具集失败只记日志并跳过。

use crate::AppState;
use crate::platform::PlatformSupport;
use crate::prompt::section::PromptSection;
use crate::store::plugin_store::{self, PluginRow};
use crate::tools::ToolRegistry;
use crate::tools::BuiltinProvider;
use crate::tools::builtin;
use crate::tools::definition::{ToolDefinition, ToolExposure};

/// 组装本轮工具集与对应的工具集提示词段落。
pub async fn build_toolsets_and_prompt(state: &AppState) -> (ToolRegistry, Vec<PromptSection>) {
    let entries: Vec<PluginRow> = match state
        .db
        .with_conn(|conn| plugin_store::list_plugin_rows(conn))
    {
        Ok(rows) => rows.into_iter().filter(|row| row.enabled).collect(),
        Err(err) => {
            tracing::warn!(error = %err, "读取工具集总表失败，本轮不提供工具");
            return (ToolRegistry::new(Vec::new()), Vec::new());
        }
    };

    let platform = PlatformSupport::current();
    let mut definitions: Vec<ToolDefinition> = Vec::new();
    let mut sections: Vec<PromptSection> = Vec::new();

    for entry in entries {
        let tool_set = match entry.source.as_str() {
            "builtin" => match builtin::tool_set_by_id(&entry.id) {
                Some(tool_set) => tool_set,
                None => {
                    tracing::warn!(toolset_id = %entry.id, "未知内置工具集条目，跳过");
                    continue;
                }
            },
            "mcp" => state.mcp.tool_set(&state.db, &entry).await,
            "script" => state.scripts.tool_set(&state.db, &entry, platform),
            other => {
                tracing::warn!(toolset_id = %entry.id, source = %other, "未知工具集来源，跳过");
                continue;
            }
        };

        definitions.extend(tool_set.tools);
        sections.extend(tool_set.prompt_sections);
    }

    let mut registry = ToolRegistry::new(definitions);

    // 没有任何按需工具时，tool_search 没有存在的意义，直接隐藏。
    if !registry.has_deferred() {
        registry.set_exposure_by_server_id(
            &BuiltinProvider::ToolSearch.server_id(),
            ToolExposure::Hidden,
        );
    }

    (registry, sections)
}

/// 兼容入口：只取工具注册表（测试使用）。
pub async fn build_tool_registry(state: &AppState) -> ToolRegistry {
    build_toolsets_and_prompt(state).await.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppResult;
    use crate::tools::definition::ToolOrigin;
    use crate::llm::secret_store::SecretStore;
    use crate::session::generation_registry::GenerationRegistry;
    use crate::session::temp_session_store::TempSessionStore;
    use crate::store::db::Database;
    use crate::store::migration;

    fn test_state() -> AppState {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| -> AppResult<()> {
                migration::run_migrations(conn)?;
                Ok(())
            })
            .expect("迁移失败");
        let plugins = crate::plugin::PluginHost::new(&database).expect("插件宿主初始化失败");
        AppState {
            db: database,
            temp_sessions: TempSessionStore::new(),
            generation: GenerationRegistry::new(),
            secrets: SecretStore::new(&std::env::temp_dir()),
            approvals: crate::agent::approval_registry::ApprovalRegistry::new(),
            mcp: crate::mcp::McpManager::new(),
            scripts: crate::script::ScriptManager::new(std::env::temp_dir()),
            plugins,
            compaction_cache: crate::llm::compaction::CompactionCache::new(),
            memory: crate::memory::MemoryService::new(std::env::temp_dir()),
            data_dir: std::path::PathBuf::from("."),
        }
    }

    fn set_enabled(state: &AppState, server_id: &str, enabled: bool) {
        state
            .db
            .with_conn(|conn| plugin_store::set_plugin_enabled(conn, server_id, enabled))
            .expect("切换启用状态失败");
    }

    #[tokio::test]
    async fn default_registry_has_builtin_entries_from_plugins_table() {
        let state = test_state();
        let registry = build_tool_registry(&state).await;
        // 记忆 6 + 日程 6 + UI 2 + 时间 1 = 15 可见；echo 停用；tool_search 无按需工具时隐藏但注册。
        assert_eq!(registry.visible().len(), 15, "默认可见内置工具应为 15");
        assert_eq!(registry.len(), 16, "注册总数含 tool_search 应为 16");
        assert!(registry.resolve("builtin-memory__search_memory").is_some());
        assert!(registry.resolve("builtin-schedule__add_schedule").is_some());
        assert!(registry.resolve("builtin-ui__send_message_to_user").is_some());
        assert!(registry.resolve("builtin-time__get_current_time").is_some());
        assert!(registry.resolve("builtin-echo__echo").is_none());
        let ts = registry
            .resolve("builtin-tool_search__tool_search")
            .expect("tool_search 已注册");
        assert!(matches!(ts.exposure, ToolExposure::Hidden));
    }

    #[tokio::test]
    async fn disabling_toolset_in_plugins_table_removes_tools_and_sections() {
        let state = test_state();
        set_enabled(&state, "builtin-memory", false);
        let (registry, sections) = build_toolsets_and_prompt(&state).await;
        assert!(registry.resolve("builtin-memory__search_memory").is_none());
        assert!(registry.resolve("builtin-schedule__add_schedule").is_some());

        let visible = registry.visible_tools();
        let rendered_memory: Vec<_> = sections
            .iter()
            .filter(|s| s.name.starts_with("tool:memory:"))
            .filter(|s| s.render(&visible).is_some())
            .collect();
        assert!(rendered_memory.is_empty(), "停用记忆后不应输出记忆提示词段落");
    }

    #[tokio::test]
    async fn enabled_echo_comes_from_builtin_table_entry() {
        let state = test_state();
        set_enabled(&state, "builtin-echo", true);
        let registry = build_tool_registry(&state).await;
        let echo = registry.resolve("builtin-echo__echo").expect("应暴露 echo");
        assert_eq!(echo.origin, ToolOrigin::Builtin);
    }

    #[tokio::test]
    async fn tools_are_ordered_builtin_first_and_byte_sorted() {
        let state = test_state();
        set_enabled(&state, "builtin-echo", true);
        let registry = build_tool_registry(&state).await;
        let names: Vec<String> = registry
            .visible()
            .into_iter()
            .map(|definition| definition.model_name.clone())
            .collect();
        let mut sorted = names.clone();
        sorted.sort();
        assert_eq!(names, sorted, "内置工具应按模型可见名升序");
        assert!(names.iter().all(|name| name.starts_with("builtin-")));
    }

    #[tokio::test]
    async fn unreachable_mcp_toolset_is_skipped_without_blocking() {
        let state = test_state();
        state
            .db
            .with_conn(|conn| -> AppResult<()> {
                plugin_store::insert_plugin_row(
                    conn,
                    &PluginRow {
                        id: "srv-dead".into(),
                        name: "不可达".into(),
                        description: String::new(),
                        version: "1.0.0".into(),
                        source: "mcp".into(),
                        enabled: true,
                        is_system: false,
                        created_at: 1,
                        updated_at: 1,
                        server_name: Some("dead".into()),
                        tool_loading: "eager".into(),
                        tool_timeout_ms: None,
                        startup_timeout_ms: Some(200),
                    },
                )?;
                crate::mcp::store::upsert_transport_json(
                    conn,
                    "srv-dead",
                    "{\"kind\":\"http\",\"url\":\"http://127.0.0.1:9/mcp\"}",
                )?;
                Ok(())
            })
            .expect("插入失败");

        let registry = build_tool_registry(&state).await;
        assert!(registry.resolve("builtin-memory__search_memory").is_some());
        assert!(
            registry
                .all_definitions()
                .into_iter()
                .all(|definition| definition.origin != ToolOrigin::Mcp)
        );
    }
}
