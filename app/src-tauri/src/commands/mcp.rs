//! 旧 MCP 服务器配置命令的薄兼容层。
//!
//! 底层仅读写 `plugins` 单一权威表（统一插件宿主），不维护第二套存储；
//! 上线新插件页后前端应改用 `commands::plugin` 的插件命令。

use tauri::State;

use crate::AppState;
use crate::error::{AppError, AppResult};
use crate::mcp::config::{McpServerInput, McpServerTestResult, McpServerView, McpTransport};
use crate::plugin::contract::{McpPluginInput, PluginSource, PluginTestResult, PluginView};
use crate::store::plugin_store;

fn plugin_view_to_mcp_view(view: PluginView) -> Option<McpServerView> {
    let transport = match view.source {
        PluginSource::Mcp => view.mcp_transport?,
        PluginSource::Script => return None,
        PluginSource::Builtin => {
            let provider = view.builtin_provider?;
            view.mcp_transport
                .unwrap_or(McpTransport::Builtin { provider })
        }
    };
    Some(McpServerView {
        id: view.id,
        name: view.name,
        transport,
        enabled: view.enabled,
        is_builtin: view.source == PluginSource::Builtin,
        created_at: view.created_at,
        updated_at: view.updated_at,
        server_name: view.server_name,
        tool_loading: view.tool_loading,
        tool_timeout_ms: view.tool_timeout_ms,
        startup_timeout_ms: view.startup_timeout_ms,
    })
}

fn require_mcp_view(view: PluginView) -> AppResult<McpServerView> {
    plugin_view_to_mcp_view(view)
        .ok_or_else(|| AppError::NotFound("该插件不是 MCP 服务器".into()))
}

/// 旧保存接口的内置条目校验：只允许启停，名称与传输必须与当前视图一致。
fn validate_legacy_builtin_edit(view: &PluginView, input: &McpServerInput) -> AppResult<()> {
    if view.name.trim() != input.name.trim() {
        return Err(AppError::InvalidInput(
            "内置 MCP 服务器不允许修改名称".into(),
        ));
    }
    let expected_transport = view
        .mcp_transport
        .clone()
        .or_else(|| {
            view.builtin_provider
                .clone()
                .map(|provider| McpTransport::Builtin { provider })
        })
        .ok_or_else(|| AppError::InvalidInput("内置插件不是 MCP 服务器".into()))?;
    if expected_transport != input.transport {
        return Err(AppError::InvalidInput(
            "内置 MCP 服务器不允许修改传输方式".into(),
        ));
    }
    Ok(())
}

#[tauri::command]
pub async fn list_mcp_servers(state: State<'_, AppState>) -> AppResult<Vec<McpServerView>> {
    let views = state.plugins.list_plugin_views(state.inner()).await?;
    Ok(views.into_iter().filter_map(plugin_view_to_mcp_view).collect())
}

/// 新增或更新服务器。内置条目只允许启停：名称与传输必须与当前插件视图一致。
#[tauri::command]
pub async fn save_mcp_server(
    state: State<'_, AppState>,
    input: McpServerInput,
) -> AppResult<McpServerView> {
    let state_ref = state.inner();
    let requested_id = input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let existing = match &requested_id {
        Some(plugin_id) => state_ref
            .db
            .with_conn(|conn| plugin_store::find_plugin_row(conn, plugin_id))?,
        None => None,
    };

    if let Some(row) = existing.as_ref()
        && row.source == "builtin"
    {
        let view = state_ref.plugins.plugin_view(state_ref, &row.id).await?;
        validate_legacy_builtin_edit(&view, &input)?;
        let enabled = input.enabled.unwrap_or(view.enabled);
        let updated = state_ref
            .plugins
            .set_enabled(state_ref, &row.id, enabled)
            .await?;
        return require_mcp_view(updated);
    }

    let updated = state_ref
        .plugins
        .save_mcp_plugin(
            state_ref,
            McpPluginInput {
                id: requested_id,
                name: input.name,
                transport: input.transport,
                enabled: input.enabled,
                tool_loading: input.tool_loading,
                tool_timeout_ms: input.tool_timeout_ms,
                startup_timeout_ms: input.startup_timeout_ms,
            },
        )
        .await?;
    require_mcp_view(updated)
}

#[tauri::command]
pub fn delete_mcp_server(state: State<'_, AppState>, server_id: String) -> AppResult<()> {
    let state_ref = state.inner();
    let row = state_ref
        .db
        .with_conn(|conn| plugin_store::find_plugin_row(conn, &server_id))?
        .ok_or_else(|| AppError::NotFound(format!("MCP 服务器 {server_id} 不存在")))?;
    if row.source == "builtin" {
        return Err(AppError::InvalidInput("内置 MCP 服务器不允许删除".into()));
    }
    state_ref.plugins.delete_plugin(state_ref, &server_id)
}

#[tauri::command]
pub async fn set_mcp_server_enabled(
    state: State<'_, AppState>,
    server_id: String,
    enabled: bool,
) -> AppResult<McpServerView> {
    let updated = state
        .plugins
        .set_enabled(state.inner(), &server_id, enabled)
        .await?;
    require_mcp_view(updated)
}

/// 连通性测试不修改配置；内置插件直接返回其工具定义，不建立网络连接。
#[tauri::command]
pub async fn test_mcp_server(
    state: State<'_, AppState>,
    server_id: String,
) -> AppResult<McpServerTestResult> {
    let result: PluginTestResult = state
        .plugins
        .test_plugin(state.inner(), &server_id)
        .await?;
    Ok(McpServerTestResult {
        ok: result.ok,
        message: result.message,
        latency_ms: result.latency_ms,
        tools: result.tools,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::config::ToolLoading;
    use crate::plugin::contract::PluginCapabilityTag;

    fn sample_plugin(
        id: &str,
        source: PluginSource,
        builtin_provider: Option<&str>,
        transport: Option<McpTransport>,
    ) -> PluginView {
        PluginView {
            id: id.into(),
            name: "测试".into(),
            description: String::new(),
            version: "1.0.0".into(),
            source,
            enabled: true,
            is_system: false,
            capabilities: vec![PluginCapabilityTag::McpServer],
            builtin_provider: builtin_provider.map(str::to_string),
            mcp_transport: transport,
            tool_count: 1,
            proactive_service_count: 0,
            data_providers: Vec::new(),
            server_name: None,
            tool_loading: ToolLoading::Eager,
            tool_timeout_ms: None,
            startup_timeout_ms: None,
            created_at: 1,
            updated_at: 2,
        }
    }

    #[test]
    fn legacy_view_conversion_keeps_builtin_and_external_transports() {
        let echo = sample_plugin(
            "builtin-echo",
            PluginSource::Builtin,
            Some("echo"),
            Some(McpTransport::Builtin {
                provider: "echo".into(),
            }),
        );
        let view = plugin_view_to_mcp_view(echo).expect("内置 Echo 应转换为旧视图");
        assert!(view.is_builtin);
        assert_eq!(
            view.transport,
            McpTransport::Builtin {
                provider: "echo".into()
            }
        );
        assert_eq!(view.id, "builtin-echo");

        let external = sample_plugin(
            "srv-1",
            PluginSource::Mcp,
            None,
            Some(McpTransport::Http {
                url: "https://example.com/mcp".into(),
                headers: vec![],
            }),
        );
        let view = plugin_view_to_mcp_view(external).expect("外部插件应转换为旧视图");
        assert!(!view.is_builtin);
        assert!(matches!(view.transport, McpTransport::Http { .. }));

        // 纯内部工具插件（builtin-ui）不进入旧 MCP 服务器列表。
        let ui = sample_plugin("builtin-ui", PluginSource::Builtin, None, None);
        assert!(plugin_view_to_mcp_view(ui).is_none());
    }

    #[test]
    fn legacy_builtin_edit_only_allows_enabled_toggle() {
        let view = sample_plugin(
            "builtin-echo",
            PluginSource::Builtin,
            Some("echo"),
            Some(McpTransport::Builtin {
                provider: "echo".into(),
            }),
        );
        let same = McpServerInput {
            id: Some("builtin-echo".into()),
            name: "测试".into(),
            transport: McpTransport::Builtin {
                provider: "echo".into(),
            },
            enabled: Some(true),
            tool_loading: None,
            tool_timeout_ms: None,
            startup_timeout_ms: None,
        };
        assert!(validate_legacy_builtin_edit(&view, &same).is_ok());

        let mut renamed = same.clone();
        renamed.name = "改名".into();
        assert!(matches!(
            validate_legacy_builtin_edit(&view, &renamed),
            Err(AppError::InvalidInput(_))
        ));

        let mut changed_transport = same;
        changed_transport.transport = McpTransport::Http {
            url: "https://example.com/mcp".into(),
            headers: vec![],
        };
        assert!(matches!(
            validate_legacy_builtin_edit(&view, &changed_transport),
            Err(AppError::InvalidInput(_))
        ));
    }
}
