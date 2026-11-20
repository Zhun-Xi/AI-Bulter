//! 工具执行器：解析参数 → 检查服务器可用 → 带超时调用 MCP → 截断超长结果。
//!
//! 审批不在这里做：调用方先完成审批状态机，再进入本执行器。
//! 错误一律转成工具结果回填模型，不直接终止整轮。

use std::time::Duration;

use crate::AppState;
use crate::store::mcp_store;
use crate::tools::definitions::{ToolCallRequest, ToolCallResult};
use crate::tools::registry::ToolRegistry;

/// 单次工具执行超时。
pub const TOOL_TIMEOUT: Duration = Duration::from_secs(60);
/// 回填给模型的结果上限，超出即截断并标注。
pub const TOOL_RESULT_MAX_CHARS: usize = 16_000;
const TRUNCATION_SUFFIX: &str = "…（已截断）";

pub async fn execute_tool(
    state: &AppState,
    registry: &ToolRegistry,
    call: &ToolCallRequest,
) -> ToolCallResult {
    let (server_id, tool_name) = match resolve_target(registry, call) {
        Some(target) => target,
        None => return ToolCallResult::failure(format!("未知工具: {}", call.model_name)),
    };

    let arguments: serde_json::Value = match serde_json::from_str(&call.arguments_json) {
        Ok(arguments) => arguments,
        Err(err) => {
            return ToolCallResult::failure(format!("工具参数不是合法 JSON: {err}"));
        }
    };

    let row = match state
        .db
        .with_conn(|conn| mcp_store::find_mcp_server_row(conn, &server_id))
    {
        Ok(Some(row)) => row,
        Ok(None) => {
            return ToolCallResult::failure(format!("MCP 服务器 {server_id} 不存在"));
        }
        Err(err) => {
            return ToolCallResult::failure(format!("读取 MCP 配置失败: {err}"));
        }
    };
    if !row.enabled {
        return ToolCallResult::failure(format!("MCP 服务器 {server_id} 已停用"));
    }

    let outcome = tokio::time::timeout(
        TOOL_TIMEOUT,
        state.mcp.call_tool(&row, &tool_name, arguments),
    )
    .await;
    match outcome {
        Ok(Ok(text)) => ToolCallResult::success(truncate_tool_result(text)),
        Ok(Err(err)) => ToolCallResult::failure(format!("工具执行失败: {err}")),
        Err(_) => ToolCallResult::failure(format!("工具执行超时（{} 秒）", TOOL_TIMEOUT.as_secs())),
    }
}

/// 调用方通常已从注册表反查到服务器与原始工具名；缺失时用模型名兜底反查。
fn resolve_target(registry: &ToolRegistry, call: &ToolCallRequest) -> Option<(String, String)> {
    if !call.server_id.is_empty() && !call.tool_name.is_empty() {
        return Some((call.server_id.clone(), call.tool_name.clone()));
    }
    let definition = registry.find_by_model_name(&call.model_name)?;
    Some((definition.server_id.clone(), definition.tool_name.clone()))
}

fn truncate_tool_result(text: String) -> String {
    if text.chars().count() <= TOOL_RESULT_MAX_CHARS {
        return text;
    }
    let mut truncated: String = text.chars().take(TOOL_RESULT_MAX_CHARS).collect();
    truncated.push_str(TRUNCATION_SUFFIX);
    truncated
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
            secrets: SecretStore::new(),
            approvals: crate::agent::approval_registry::ApprovalRegistry::new(),
            mcp: crate::mcp::McpManager::new(),
            compaction_cache: crate::llm::compaction::CompactionCache::new(),
            data_dir: std::path::PathBuf::from("."),
        }
    }

    fn echo_call(arguments_json: &str) -> ToolCallRequest {
        ToolCallRequest {
            id: "call_1".into(),
            server_id: "builtin-echo".into(),
            tool_name: "echo".into(),
            model_name: "builtin-echo__echo".into(),
            arguments_json: arguments_json.into(),
        }
    }

    fn enable_echo(state: &AppState) {
        state
            .db
            .with_conn(|conn| mcp_store::set_mcp_server_enabled(conn, "builtin-echo", true))
            .expect("启用内置 Echo 失败");
    }

    #[tokio::test]
    async fn builtin_echo_returns_text() {
        let state = test_state();
        enable_echo(&state);
        let result = execute_tool(
            &state,
            &ToolRegistry::default(),
            &echo_call(r#"{"text":"hi"}"#),
        )
        .await;
        assert!(result.ok);
        assert!(!result.is_error);
        assert_eq!(result.content, "hi");
    }

    #[tokio::test]
    async fn invalid_arguments_and_unknown_server_are_failures() {
        let state = test_state();
        enable_echo(&state);
        let result = execute_tool(&state, &ToolRegistry::default(), &echo_call("not-json")).await;
        assert!(result.is_error);
        assert!(result.content.contains("JSON"));

        let mut call = echo_call("{}");
        call.server_id = "missing".into();
        let result = execute_tool(&state, &ToolRegistry::default(), &call).await;
        assert!(result.is_error);
        assert!(result.content.contains("不存在"));
    }

    #[tokio::test]
    async fn disabled_server_is_a_failure() {
        let state = test_state();
        let result = execute_tool(
            &state,
            &ToolRegistry::default(),
            &echo_call(r#"{"text":"hi"}"#),
        )
        .await;
        assert!(result.is_error);
        assert!(result.content.contains("已停用"));
    }

    #[tokio::test]
    async fn missing_server_reference_without_registry_is_a_failure() {
        let state = test_state();
        let mut call = echo_call("{}");
        call.server_id = String::new();
        call.tool_name = String::new();
        let result = execute_tool(&state, &ToolRegistry::default(), &call).await;
        assert!(result.is_error);
        assert!(result.content.contains("未知工具"));
    }

    #[test]
    fn long_result_is_truncated_with_marker() {
        let long = "字".repeat(TOOL_RESULT_MAX_CHARS + 1);
        let truncated = truncate_tool_result(long);
        assert!(truncated.ends_with(TRUNCATION_SUFFIX));
        assert_eq!(
            truncated.chars().count(),
            TOOL_RESULT_MAX_CHARS + TRUNCATION_SUFFIX.chars().count()
        );
        assert_eq!(truncate_tool_result("短".into()), "短");
    }
}
