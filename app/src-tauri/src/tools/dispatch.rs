//! 工具分派：唯一执行入口。
//!
//! 调用方（`agent`）只知道「要执行哪个模型可见名」，不再判断来源，
//! 也不再按 `server_id` 写分支。分派依据是注册表里的 `ToolOrigin`：
//!
//! - `Builtin(provider)` → 对应 provider 的进程内 `execute`；
//! - `Mcp` → 交给 `McpManager` 的连接层。
//!
//! 超时也在这里统一施加：内置工具用固定预算，外部 MCP 用每服务器配置的超时
//! （抄 deepseek-harness 的 `toolCallTimeoutMs`）。

use std::time::Duration;

use serde_json::Value;

use crate::AppState;
use crate::error::{AppError, AppResult};
use crate::memory::models::MemoryTurnContext;
use crate::tools::builtin;
use crate::tools::definition::{ToolCallResult, ToolDefinition, ToolOrigin};
use crate::tools::registry::ToolRegistry;

/// 内置工具的固定执行超时。
pub const BUILTIN_TOOL_TIMEOUT: Duration = Duration::from_secs(60);
/// 回填给模型的结果上限，超出即截断并标注。
pub const TOOL_RESULT_MAX_CHARS: usize = 16_000;
/// 外部 MCP 服务器未配置超时时的默认值（与 DSH `DEFAULT_TOOL_CALL_TIMEOUT_MS` 一致）。
pub const DEFAULT_MCP_TOOL_TIMEOUT_MS: i64 = 60_000;
const TRUNCATION_SUFFIX: &str = "…（已截断）";

/// 一次工具调用的完整上下文。
pub struct DispatchContext<'a> {
    pub state: &'a AppState,
    pub memory_context: &'a MemoryTurnContext,
    /// 工具调用嵌套深度：模型直接发起为 0，脚本内 callTool 每次 +1。
    pub call_depth: u32,
    /// 当前调用链上经过的脚本工具集 id（防自/互递归排队死锁）。
    pub script_stack: Vec<String>,
}

impl<'a> DispatchContext<'a> {
    pub fn new(state: &'a AppState, memory_context: &'a MemoryTurnContext) -> Self {
        Self { state, memory_context, call_depth: 0, script_stack: Vec::new() }
    }
}

/// 脚本内 `callTool` 允许的最大嵌套层数。
pub const MAX_SCRIPT_CALL_DEPTH: u32 = 3;

/// 执行一次工具调用。所有错误都转成 `ToolCallResult`，不向上抛。
pub async fn dispatch(
    context: &DispatchContext<'_>,
    registry: &mut ToolRegistry,
    definition: &ToolDefinition,
    arguments: Value,
) -> ToolCallResult {
    match definition.origin {
        ToolOrigin::Builtin => {
            let outcome = tokio::time::timeout(
                BUILTIN_TOOL_TIMEOUT,
                execute_builtin(context, registry, definition, arguments, now_millis()),
            )
            .await;
            match outcome {
                Ok(Ok(result)) => result,
                Ok(Err(message)) => ToolCallResult::failure(format!("工具执行失败: {message}")),
                Err(_) => ToolCallResult::failure(format!(
                    "工具执行超时（{} 秒）",
                    BUILTIN_TOOL_TIMEOUT.as_secs()
                )),
            }
        }
        ToolOrigin::Mcp => {
            match context
                .state
                .mcp
                .call_tool_by_id(
                    &context.state.db,
                    &definition.server_id,
                    &definition.tool_name,
                    arguments,
                )
                .await
            {
                Ok(text) => ToolCallResult::success(truncate_tool_result(text)),
                Err(err) => ToolCallResult::failure(format!("工具执行失败: {err}")),
            }
        }
        ToolOrigin::Script => {
            context
                .state
                .scripts
                .call_tool(context, &definition.server_id, &definition.tool_name, arguments)
                .await
        }
    }
}

/// 内置 provider 的分派：按登记表取该能力的统一执行入口，不再逐个 match。
async fn execute_builtin(
    context: &DispatchContext<'_>,
    registry: &mut ToolRegistry,
    definition: &ToolDefinition,
    arguments: Value,
    now_ms: i64,
) -> Result<ToolCallResult, String> {
    let capability = builtin::BUILTIN_CAPABILITIES
        .iter()
        .find(|cap| builtin::server_id_of(cap.provider_str) == definition.server_id)
        .ok_or_else(|| format!("未知内置工具集: {}", definition.server_id))?;
    let mut execute_context = builtin::BuiltinExecuteContext {
        state: context.state,
        memory_context: context.memory_context,
        registry,
        now_ms,
    };
    let result = (capability.execute)(&mut execute_context, &definition.tool_name, arguments).await?;
    Ok(ToolCallResult {
        ok: result.ok,
        content: truncate_tool_result(result.content),
        is_error: result.is_error,
        block: result.block,
    })
}

/// 截断超长结果，避免一次工具输出吃掉整个上下文预算。
pub fn truncate_tool_result(text: String) -> String {
    if text.chars().count() <= TOOL_RESULT_MAX_CHARS {
        return text;
    }
    let mut truncated: String = text.chars().take(TOOL_RESULT_MAX_CHARS).collect();
    truncated.push_str(TRUNCATION_SUFFIX);
    truncated
}

/// 把模型回传的模型可见名解析成注册表元素。
///
/// 未命中时返回 `None`，调用方据此回填「未知工具」而不是 panic。
pub fn resolve<'a>(
    registry: &'a ToolRegistry,
    model_name: &str,
) -> AppResult<&'a ToolDefinition> {
    registry
        .resolve(model_name)
        .ok_or_else(|| AppError::InvalidInput(format!("未知工具: {model_name}")))
}

/// 按模型可见名只读解析工具定义（供脚本内 `callTool` 使用，不要求调用方持有本轮注册表）。
pub async fn resolve_tool_by_model_name(state: &AppState, model_name: &str) -> Option<ToolDefinition> {
    // 1) 内置工具
    for capability in builtin::BUILTIN_CAPABILITIES {
        if let Some(ts) = builtin::tool_set_by_id(&builtin::server_id_of(capability.provider_str)) {
            if let Some(def) = ts.tools.into_iter().find(|t| t.model_name == model_name) {
                return Some(def);
            }
        }
        let _ = capability;
    }
    // 2) 已启用的外部 MCP 服务器（优先读连接缓存目录）
    let mcp_rows = state
        .db
        .with_conn(|conn| crate::mcp::store::list_mcp_server_rows(conn))
        .unwrap_or_default();
    for row in mcp_rows.into_iter().filter(|row| row.enabled) {
        if let Ok(tools) = state.mcp.list_tools(&row).await {
            if let Some(def) = crate::tools::external::definitions_for_server(&row, &tools)
                .into_iter()
                .find(|t| t.model_name == model_name)
            {
                return Some(def);
            }
        }
    }
    // 3) 脚本插件（仅平台开放时）
    let script_rows = state
        .db
        .with_conn(|conn| crate::store::plugin_store::list_plugin_rows(conn))
        .unwrap_or_default();
    for row in script_rows
        .into_iter()
        .filter(|row| row.enabled && row.source == "script")
    {
        if let Some(def) = state
            .scripts
            .find_tool_definition(&state.db, &row, model_name)
            .await
        {
            return Some(def);
        }
    }
    None
}

fn now_millis() -> i64 {
    crate::session::now_millis()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::secret_store::SecretStore;
    use crate::session::generation_registry::GenerationRegistry;
    use crate::session::temp_session_store::TempSessionStore;
    use crate::store::db::Database;
    use crate::store::migration;
    use crate::tools::definition::{ToolDefinition, ToolOrigin};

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

    fn memory_context() -> MemoryTurnContext {
        MemoryTurnContext {
            conversation_id: "conv-1".into(),
            user_node_id: None,
            user_content: String::new(),
            attachments: Vec::new(),
        }
    }

    fn echo_definition() -> ToolDefinition {
        builtin::echo::tool_definitions().remove(0)
    }

    #[tokio::test]
    async fn echo_executes_in_process() {
        let state = test_state();
        let mut registry = ToolRegistry::new(builtin::echo::tool_definitions());
        let mc = memory_context();
        let context = DispatchContext::new(&state, &mc);
        let definition = echo_definition();
        let result = dispatch(
            &context,
            &mut registry,
            &definition,
            serde_json::json!({"text": "hi"}),
        )
        .await;
        assert!(result.ok, "{}", result.content);
        assert_eq!(result.content, "hi");
        assert!(result.block.is_none());
    }

    #[tokio::test]
    async fn ui_tool_returns_message_block() {
        let state = test_state();
        let mut registry = ToolRegistry::new(builtin::ui::tool_definitions());
        let mc = memory_context();
        let context = DispatchContext::new(&state, &mc);
        let definition = registry
            .resolve("builtin-ui__send_message_to_user")
            .expect("应存在")
            .clone();
        let result = dispatch(
            &context,
            &mut registry,
            &definition,
            serde_json::json!({"content": "在的", "intent": "打招呼"}),
        )
        .await;
        assert!(result.ok, "{}", result.content);
        assert!(result.block.is_some(), "UI 工具应产出消息块");
    }

    #[tokio::test]
    async fn time_tool_executes_in_process() {
        let state = test_state();
        let mut registry = ToolRegistry::new(builtin::time::tool_definitions());
        let mc = memory_context();
        let context = DispatchContext::new(&state, &mc);
        let definition = registry
            .resolve("builtin-time__get_current_time")
            .expect("应存在")
            .clone();
        let result = dispatch(&context, &mut registry, &definition, serde_json::json!({})).await;
        assert!(result.ok, "{}", result.content);
        let parsed: Value = serde_json::from_str(&result.content).expect("应为 JSON");
        assert!(
            parsed["datetime"]
                .as_str()
                .is_some_and(|text| !text.is_empty())
        );
        assert!(parsed["timestampMs"].as_i64().is_some());
    }

    #[tokio::test]
    async fn tool_search_promotes_through_dispatch() {
        let state = test_state();
        let mut definitions = builtin::tool_search::tool_definitions();
        definitions.push(
            ToolDefinition::new(
                "github",
                "create_issue",
                "建 issue",
                serde_json::json!({"type": "object"}),
                ToolOrigin::Mcp,
            )
            .with_exposure(crate::tools::ToolExposure::Deferred),
        );
        let mut registry = ToolRegistry::new(definitions);
        let mc = memory_context();
        let context = DispatchContext::new(&state, &mc);
        let definition = registry
            .resolve("builtin-tool_search__tool_search")
            .expect("应存在")
            .clone();
        let result = dispatch(
            &context,
            &mut registry,
            &definition,
            serde_json::json!({"query": "select:github__create_issue"}),
        )
        .await;
        assert!(result.ok, "{}", result.content);
        assert!(
            registry
                .resolve("github__create_issue")
                .expect("应存在")
                .exposure
                .is_direct()
        );
    }

    #[tokio::test]
    async fn unknown_builtin_tool_is_a_failure() {
        let state = test_state();
        let mut registry = ToolRegistry::new(Vec::new());
        let mut definition = echo_definition();
        definition.tool_name = "missing".into();
        let mc = memory_context();
        let context = DispatchContext::new(&state, &mc);
        let result = dispatch(&context, &mut registry, &definition, serde_json::json!({})).await;
        assert!(result.is_error);
        assert!(result.content.contains("不支持") || result.content.contains("失败"));
    }

    #[tokio::test]
    async fn missing_mcp_server_is_a_failure() {
        let state = test_state();
        let mut registry = ToolRegistry::new(Vec::new());
        let definition = ToolDefinition::new(
            "no-such-server",
            "ping",
            "说明",
            serde_json::json!({"type": "object"}),
            ToolOrigin::Mcp,
        );
        let mc = memory_context();
        let context = DispatchContext::new(&state, &mc);
        let result = dispatch(&context, &mut registry, &definition, serde_json::json!({})).await;
        assert!(result.is_error);
        assert!(result.content.contains("不存在"));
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

    #[test]
    fn resolve_reports_unknown_tool() {
        let registry = ToolRegistry::new(builtin::echo::tool_definitions());
        assert!(resolve(&registry, "builtin-echo__echo").is_ok());
        let err = resolve(&registry, "missing__tool").expect_err("应报未知工具");
        assert!(err.to_string().contains("未知工具"));
    }
}
