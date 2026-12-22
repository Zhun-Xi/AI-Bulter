//! 工具注册表组装：已启用的 MCP 服务器 + 内置工具。
//!
//! 单个服务器失败只记日志并跳过，聊天不被阻塞。

use crate::AppState;
use crate::mcp::config::{McpToolInfo, loose_tool_parameters_schema};
use crate::store::mcp_store::{self, McpServerRow};
use crate::tools::definitions::{ToolDefinition, ToolSource, build_builtin_echo_definition};
use crate::tools::{naming, registry::ToolRegistry};

/// 内置 Echo 的服务器 id，与迁移预置条目保持一致。
const BUILTIN_ECHO_SERVER_ID: &str = "builtin-echo";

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

    let mut definitions = Vec::new();
    let mut builtin_echo_enabled = false;
    for row in rows.iter().filter(|row| row.enabled) {
        if row.id == crate::memory::BUILTIN_MEMORY_SERVER_ID {
            // 内置记忆库使用进程内定义（含精确参数 Schema），不连接 MCP。
            definitions.extend(crate::memory::builtin_mcp::tool_definitions());
            continue;
        }
        if row.id == crate::schedule::BUILTIN_SCHEDULE_SERVER_ID {
            // 内置日程使用进程内定义（含精确参数 Schema），不连接 MCP。
            definitions.extend(crate::schedule::builtin_mcp::tool_definitions());
            continue;
        }
        if row.id == BUILTIN_ECHO_SERVER_ID {
            // 内置 Echo 使用进程内定义（含精确参数 Schema），不走 MCP 目录。
            builtin_echo_enabled = true;
            continue;
        }
        match state.mcp.list_tools(row).await {
            Ok(tools) => {
                definitions.extend(tools.iter().map(|tool| definition_from_tool(row, tool)))
            }
            Err(err) => {
                tracing::warn!(
                    server_id = %row.id,
                    error = %err,
                    "MCP 服务器不可用，本轮跳过其工具"
                );
            }
        }
    }
    if builtin_echo_enabled {
        definitions.push(build_builtin_echo_definition());
    }

    naming::assign_unique_model_names(&mut definitions);
    ToolRegistry::new(definitions)
}

/// 在已启用的 MCP/内置工具基础上追加内置 UI 交互工具（`show_cards` / `send_message_to_user`）。
pub async fn build_agent_tool_registry(state: &AppState) -> ToolRegistry {
    let base = build_tool_registry(state).await;
    let mut definitions = base.all_definitions().to_vec();
    definitions.extend(crate::agent::ui_tools::tool_definitions());
    naming::assign_unique_model_names(&mut definitions);
    ToolRegistry::new(definitions)
}

fn definition_from_tool(row: &McpServerRow, tool: &McpToolInfo) -> ToolDefinition {
    ToolDefinition {
        server_id: row.id.clone(),
        tool_name: tool.name.clone(),
        model_name: naming::build_model_name(&row.id, &tool.name),
        description: tool.description.clone(),
        parameters: tool_parameters(tool),
        source: ToolSource::Mcp,
    }
}

/// 使用服务器上报的参数 Schema；空对象或缺失时回退宽松 Schema。
fn tool_parameters(tool: &McpToolInfo) -> serde_json::Value {
    match tool.parameters.as_object() {
        Some(map) if !map.is_empty() => tool.parameters.clone(),
        _ => loose_tool_parameters_schema(),
    }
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
        AppState {
            db: database,
            temp_sessions: TempSessionStore::new(),
            generation: GenerationRegistry::new(),
            secrets: SecretStore::new(&std::env::temp_dir()),
            approvals: crate::agent::approval_registry::ApprovalRegistry::new(),
            mcp: crate::mcp::McpManager::new(),
            compaction_cache: crate::llm::compaction::CompactionCache::new(),
            memory: crate::memory::MemoryService::new(std::env::temp_dir()),
            data_dir: std::path::PathBuf::from("."),
        }
    }

    fn disable_builtin_memory(state: &AppState) {
        state
            .db
            .with_conn(|conn| mcp_store::set_mcp_server_enabled(conn, "builtin-memory", false))
            .expect("停用内置记忆库失败");
    }

    fn disable_builtin_schedule(state: &AppState) {
        state
            .db
            .with_conn(|conn| mcp_store::set_mcp_server_enabled(conn, "builtin-schedule", false))
            .expect("停用内置日程失败");
    }

    #[tokio::test]
    async fn disabled_builtin_echo_is_not_exposed() {
        let state = test_state();
        disable_builtin_memory(&state);
        disable_builtin_schedule(&state);
        let registry = build_tool_registry(&state).await;
        assert!(registry.is_empty());
    }

    #[tokio::test]
    async fn enabled_builtin_echo_uses_process_definition() {
        let state = test_state();
        disable_builtin_memory(&state);
        disable_builtin_schedule(&state);
        state
            .db
            .with_conn(|conn| mcp_store::set_mcp_server_enabled(conn, "builtin-echo", true))
            .expect("启用内置 Echo 失败");

        let registry = build_tool_registry(&state).await;
        assert_eq!(registry.all_definitions().len(), 1);
        let definition = registry
            .find_by_model_name("builtin-echo__echo")
            .expect("应暴露内置 Echo");
        assert_eq!(definition.source, ToolSource::Builtin);
        assert_eq!(
            definition.parameters["properties"]["text"]["type"],
            "string"
        );
        assert_eq!(registry.specs()[0].name, "builtin-echo__echo");
    }

    #[tokio::test]
    async fn builtin_memory_tools_are_registered_by_default() {
        let state = test_state();
        let registry = build_tool_registry(&state).await;

        // 内置记忆库 6 个 + 内置日程 6 个，均默认启用。
        assert_eq!(registry.all_definitions().len(), 12);
        for tool in [
            "search_memory",
            "list_memories",
            "search_evidence",
            "add_memory",
            "update_memory",
            "delete_memory",
        ] {
            let model_name = format!("builtin-memory__{tool}");
            let definition = registry
                .find_by_model_name(&model_name)
                .unwrap_or_else(|| panic!("应暴露 {model_name}"));
            assert_eq!(definition.source, ToolSource::Builtin);
            assert_eq!(definition.server_id, "builtin-memory");
        }
        for tool in [
            "search_schedules",
            "list_schedule_occurrences",
            "add_schedule",
            "update_schedule",
            "set_schedule_status",
            "delete_schedule",
        ] {
            let model_name = format!("builtin-schedule__{tool}");
            let definition = registry
                .find_by_model_name(&model_name)
                .unwrap_or_else(|| panic!("应暴露 {model_name}"));
            assert_eq!(definition.source, ToolSource::Builtin);
            assert_eq!(definition.server_id, "builtin-schedule");
        }
        assert!(registry
            .all_definitions()
            .iter()
            .all(|definition| definition.parameters["additionalProperties"] == false));
    }

    #[tokio::test]
    async fn disabled_builtin_memory_is_not_registered() {
        let state = test_state();
        disable_builtin_memory(&state);

        let registry = build_tool_registry(&state).await;
        assert!(registry
            .all_definitions()
            .iter()
            .all(|definition| definition.server_id != "builtin-memory"));
        assert!(registry
            .find_by_model_name("builtin-memory__search_memory")
            .is_none());
    }

    fn server_row() -> McpServerRow {
        McpServerRow {
            id: "srv-remote".into(),
            name: "远程服务器".into(),
            transport_json: "{\"kind\":\"http\",\"url\":\"https://example.com/mcp\"}".into(),
            enabled: true,
            is_builtin: false,
            created_at: 1,
            updated_at: 1,
        }
    }

    fn tool_info(parameters: serde_json::Value) -> McpToolInfo {
        McpToolInfo {
            name: "search".into(),
            description: "搜索".into(),
            parameters,
        }
    }

    #[test]
    fn external_tool_parameters_are_passed_through() {
        let parameters = serde_json::json!({
            "type": "object",
            "properties": { "query": { "type": "string" } },
            "required": ["query"],
            "additionalProperties": false
        });
        let definition = definition_from_tool(&server_row(), &tool_info(parameters.clone()));

        assert_eq!(definition.parameters, parameters);
        assert_eq!(definition.source, ToolSource::Mcp);
        assert_eq!(definition.tool_name, "search");
    }

    #[test]
    fn empty_tool_parameters_fall_back_to_loose_schema() {
        let definition = definition_from_tool(&server_row(), &tool_info(serde_json::json!({})));
        assert_eq!(definition.parameters, loose_tool_parameters_schema());
    }
}
