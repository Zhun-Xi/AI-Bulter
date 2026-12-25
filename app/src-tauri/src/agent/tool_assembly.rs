//! 工具注册表组装：统一委托 `PluginHost`。
//!
//! 内置插件（含系统交互插件）与外部 MCP 插件均由插件宿主聚合；
//! 单个服务器失败只记日志并跳过，聊天不被阻塞。

use crate::AppState;
use crate::tools::registry::ToolRegistry;

pub async fn build_tool_registry(state: &AppState) -> ToolRegistry {
    state.plugins.build_tool_registry(state).await
}

/// 兼容旧调用点：Agent 工具注册表现在与普通注册表一致，系统交互工具已由插件贡献。
pub async fn build_agent_tool_registry(state: &AppState) -> ToolRegistry {
    build_tool_registry(state).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppResult;
    use crate::llm::secret_store::SecretStore;
    use crate::plugin::PluginHost;
    use crate::session::generation_registry::GenerationRegistry;
    use crate::session::temp_session_store::TempSessionStore;
    use crate::store::db::Database;
    use crate::store::migration;
    use crate::tools::definitions::ToolSource;

    fn test_state() -> AppState {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| -> AppResult<()> {
                migration::run_migrations(conn)?;
                Ok(())
            })
            .expect("迁移失败");
        let plugins = PluginHost::new(&database).expect("插件宿主初始化失败");
        AppState {
            db: database,
            temp_sessions: TempSessionStore::new(),
            generation: GenerationRegistry::new(),
            secrets: SecretStore::new(&std::env::temp_dir()),
            approvals: crate::agent::approval_registry::ApprovalRegistry::new(),
            mcp: crate::mcp::McpManager::new(),
            plugins,
            compaction_cache: crate::llm::compaction::CompactionCache::new(),
            memory: crate::memory::MemoryService::new(std::env::temp_dir()),
            data_dir: std::path::PathBuf::from("."),
        }
    }

    #[tokio::test]
    async fn build_agent_tool_registry_includes_builtin_ui_plugin() {
        let state = test_state();
        let registry = build_agent_tool_registry(&state).await;
        // 默认启用：记忆 6 + 日程 6 + 交互 2；Echo 默认停用。
        assert_eq!(registry.all_definitions().len(), 14);
        for model_name in [
            "builtin-ui__show_cards",
            "builtin-ui__send_message_to_user",
        ] {
            let definition = registry
                .find_by_model_name(model_name)
                .unwrap_or_else(|| panic!("应暴露 {model_name}"));
            assert_eq!(definition.server_id, "builtin-ui");
            assert_eq!(definition.source, ToolSource::Builtin);
        }
        assert!(
            registry
                .all_definitions()
                .iter()
                .all(|definition| definition.server_id != "builtin-echo")
        );
    }

    #[tokio::test]
    async fn disabling_builtin_plugins_hides_their_tools() {
        let state = test_state();
        state
            .plugins
            .set_enabled(&state, "builtin-memory", false)
            .await
            .expect("停用内置记忆库失败");
        state
            .plugins
            .set_enabled(&state, "builtin-schedule", false)
            .await
            .expect("停用内置日程失败");

        let registry = build_tool_registry(&state).await;
        // 只剩系统交互插件的 2 个内部工具。
        assert_eq!(registry.all_definitions().len(), 2);
        assert!(registry
            .find_by_model_name("builtin-memory__search_memory")
            .is_none());
        assert!(registry
            .find_by_model_name("builtin-schedule__search_schedules")
            .is_none());
        assert!(registry
            .find_by_model_name("builtin-ui__show_cards")
            .is_some());

        state
            .plugins
            .set_enabled(&state, "builtin-schedule", true)
            .await
            .expect("重新启用内置日程失败");
        let registry = build_tool_registry(&state).await;
        assert!(registry
            .find_by_model_name("builtin-schedule__search_schedules")
            .is_some());
    }

    #[tokio::test]
    async fn enabled_builtin_echo_is_exposed_with_legacy_name() {
        let state = test_state();
        state
            .plugins
            .set_enabled(&state, "builtin-echo", true)
            .await
            .expect("启用内置 Echo 失败");
        let registry = build_tool_registry(&state).await;
        let definition = registry
            .find_by_model_name("builtin-echo__echo")
            .expect("应暴露内置 Echo");
        assert_eq!(definition.source, ToolSource::Builtin);
        assert_eq!(
            definition.parameters["properties"]["text"]["type"],
            "string"
        );
    }
}
