//! 工具注册表组装：把「数据库里启用了什么」翻译成「本轮有哪些工具定义」。
//!
//! 组装是纯函数式的：每轮重建，不做缓存，因此不需要任何失效机制
//! （抄 Codex 每步 `build_tool_router` 的思路，粒度放宽到每轮用户消息）。
//!
//! 单个服务器失败只记日志并跳过，聊天不被阻塞。

use crate::AppState;
use crate::mcp::config::{ToolLoading, parse_transport_json};
use crate::prompt::McpInstructions;
use crate::store::mcp_store::{self, McpServerRow};
use crate::tools::ToolRegistry;
use crate::tools::builtin;
use crate::tools::definition::{BuiltinProvider, ToolDefinition, ToolExposure, ToolOrigin};
use crate::tools::external;

/// 组装本轮的工具注册表。
pub async fn build_tool_registry(state: &AppState) -> ToolRegistry {
    let rows = match state
        .db
        .with_conn(|conn| mcp_store::list_mcp_server_rows(conn))
    {
        Ok(rows) => rows,
        Err(err) => {
            tracing::warn!(error = %err, "读取 MCP 服务器配置失败，本轮不提供工具");
            return ToolRegistry::new(Vec::new());
        }
    };

    let mut definitions: Vec<ToolDefinition> = Vec::new();
    let mut enabled_builtin: Vec<BuiltinProvider> = Vec::new();

    for row in rows.iter().filter(|row| row.enabled) {
        let transport = match parse_transport_json(&row.transport_json) {
            Ok(transport) => transport,
            Err(err) => {
                tracing::warn!(
                    server_id = %row.id,
                    error = %err,
                    "MCP 传输配置无法解析，跳过该服务器"
                );
                continue;
            }
        };

        // 内置条目：记录已启用的可开关 provider，不建立连接。
        if let Some(provider) = transport.builtin_provider() {
            if provider.is_toggleable() && !enabled_builtin.contains(&provider) {
                enabled_builtin.push(provider);
            }
            continue;
        }

        // 外部服务器：拉目录并桥接成定义；单点失败只跳过。
        match state.mcp.list_tools(row).await {
            Ok(tools) => definitions.extend(external::definitions_for_server(row, &tools)),
            Err(err) => {
                tracing::warn!(
                    server_id = %row.id,
                    error = %err,
                    "MCP 服务器不可用，本轮跳过其工具"
                );
            }
        }
    }

    // 内置能力按统一登记表装载：AlwaysOn 无条件加入，Toggleable 按启用行加入。
    for capability in builtin::BUILTIN_CAPABILITIES {
        let should_load = match capability.toggle_mode {
            builtin::ToggleMode::AlwaysOn => true,
            builtin::ToggleMode::Toggleable => enabled_builtin.contains(&capability.provider),
        };
        if should_load {
            definitions.extend((capability.tool_definitions)());
        }
    }

    let mut registry = ToolRegistry::new(definitions);

    // 没有任何按需工具时，tool_search 自己没有存在的意义，直接隐藏。
    if !registry.has_deferred() {
        registry.set_exposure_of_origin(
            ToolOrigin::Builtin(BuiltinProvider::ToolSearch),
            ToolExposure::Hidden,
        );
    }

    registry
}

/// 一个外部服务器的工具是否应按需加载。
pub fn server_tool_loading(row: &McpServerRow) -> ToolLoading {
    row.tool_loading_value()
}

/// 收集已启用外部 MCP 服务器的自述说明，供提示词装配使用。
///
/// 只读内存连接缓存（`build_tool_registry` 已对本轮启用服务器拉过目录，连接还在）；
/// 未连接或没有说明的服务器直接跳过，不触发额外连接，不阻塞本轮请求。
pub async fn collect_mcp_instructions(state: &AppState) -> Vec<McpInstructions> {
    let rows = match state
        .db
        .with_conn(|conn| mcp_store::list_mcp_server_rows(conn))
    {
        Ok(rows) => rows,
        Err(err) => {
            tracing::warn!(error = %err, "读取 MCP 服务器配置失败，本轮不带 MCP 说明");
            return Vec::new();
        }
    };
    let mut instructions = Vec::new();
    for row in rows.iter().filter(|row| row.enabled) {
        let transport = match parse_transport_json(&row.transport_json) {
            Ok(transport) => transport,
            Err(_) => continue,
        };
        if transport.is_builtin() {
            continue;
        }
        if let Some(text) = state.mcp.instructions(&row.id).await {
            instructions.push(McpInstructions {
                server_name: row.name_namespace().to_string(),
                text,
            });
        }
    }
    instructions
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppResult;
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
            plugins,
            compaction_cache: crate::llm::compaction::CompactionCache::new(),
            memory: crate::memory::MemoryService::new(std::env::temp_dir()),
            data_dir: std::path::PathBuf::from("."),
        }
    }

    fn set_enabled(state: &AppState, server_id: &str, enabled: bool) {
        state
            .db
            .with_conn(|conn| mcp_store::set_mcp_server_enabled(conn, server_id, enabled))
            .expect("切换启用状态失败");
    }

    #[tokio::test]
    async fn default_registry_has_memory_schedule_and_ui_but_not_echo() {
        let state = test_state();
        let registry = build_tool_registry(&state).await;
        // 记忆 6 + 日程 6 + UI 2 + 时间 1 可见；echo 默认停用；tool_search 注册但无按需工具时隐藏。
        assert_eq!(registry.visible().len(), 15);
        assert_eq!(registry.len(), 16);
        assert!(registry.resolve("builtin-memory__search_memory").is_some());
        assert!(registry.resolve("builtin-schedule__add_schedule").is_some());
        assert!(registry.resolve("builtin-ui__send_message_to_user").is_some());
        assert!(registry.resolve("builtin-time__get_current_time").is_some());
        assert!(registry.resolve("builtin-echo__echo").is_none());
        assert!(
            registry
                .resolve("builtin-tool_search__tool_search")
                .expect("定义仍应注册")
                .exposure
                .is_direct()
                == false,
            "无按需工具时 tool_search 不应暴露"
        );
    }

    #[tokio::test]
    async fn disabled_memory_removes_its_tools() {
        let state = test_state();
        set_enabled(&state, "builtin-memory", false);
        let registry = build_tool_registry(&state).await;
        assert!(registry.resolve("builtin-memory__search_memory").is_none());
        assert!(registry.resolve("builtin-schedule__add_schedule").is_some());
    }

    #[tokio::test]
    async fn enabled_echo_appears() {
        let state = test_state();
        set_enabled(&state, "builtin-echo", true);
        let registry = build_tool_registry(&state).await;
        let echo = registry.resolve("builtin-echo__echo").expect("应暴露 echo");
        assert_eq!(echo.origin, ToolOrigin::Builtin(BuiltinProvider::Echo));
    }

    #[tokio::test]
    async fn tools_are_ordered_builtin_first() {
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
    async fn external_server_without_connection_is_skipped() {
        // 预置一条指向不可达地址的外部服务器：组装不应失败，只是没有它的工具。
        let state = test_state();
        state
            .db
            .with_conn(|conn| {
                mcp_store::insert_mcp_server_row(
                    conn,
                    &McpServerRow {
                        id: "srv-dead".into(),
                        name: "不可达".into(),
                        transport_json:
                            "{\"kind\":\"http\",\"url\":\"http://127.0.0.1:9/mcp\"}".into(),
                        enabled: true,
                        is_builtin: false,
                        created_at: 1,
                        updated_at: 1,
                        server_name: Some("dead".into()),
                        tool_loading: "eager".into(),
                        tool_timeout_ms: None,
                        startup_timeout_ms: Some(200),
                    },
                )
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

    #[tokio::test]
    async fn collect_mcp_instructions_returns_empty_without_connections() {
        let state = test_state();
        // 无任何外部服务器连接：不应尝试建连，也不应产出说明。
        let instructions = collect_mcp_instructions(&state).await;
        assert!(instructions.is_empty());
    }
}
