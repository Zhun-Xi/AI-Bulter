//! 外部 MCP 工具桥接：把 `list_tools` 的结果转成注册表元素。
//!
//! 命名抄 ZCode `toMcpToolName` 与 deepseek-harness 的命名契约：
//! `mcp__<server_name>__<tool>`，其中 `server_name` 由后端在新建时从显示名自动派生
//! （合法字符、≤32 位、唯一、此后不变），用户不必填写。这样模型看到的工具名可读、可检索，
//! 且与 server 的 uuid 解耦。
//!
//! `tool_loading` 决定 `exposure`：`on-demand` 服务器注册为 `Deferred`，
//! 由 `tool_search` 按需提升（抄 DSH 的 `McpToolLoader`）。

use crate::mcp::config::{McpToolInfo, ToolLoading, loose_tool_parameters_schema};
use crate::store::mcp_store::McpServerRow;
use crate::tools::definition::{
    AllowAlways, ToolApprovalSpec, ToolDefinition, ToolExposure, ToolOrigin,
};
use crate::tools::naming;

/// MCP 工具名的固定前缀。
pub const MCP_TOOL_PREFIX: &str = "mcp__";

/// 一个服务器的全部工具定义。
///
/// 外部工具默认必须审批、可记住「始终允许」——与内置读工具一致，但绝不允许
/// 像 `delete_*` 那样声明 `always_ask`（那是内置工具的特权，外部服务器无权要求）。
pub fn definitions_for_server(
    row: &McpServerRow,
    tools: &[McpToolInfo],
) -> Vec<ToolDefinition> {
    let namespace = row.name_namespace();
    let exposure = match row.tool_loading_value() {
        ToolLoading::Eager => ToolExposure::Direct,
        ToolLoading::OnDemand => ToolExposure::Deferred,
    };
    tools
        .iter()
        .map(|tool| {
            let parameters = match tool.parameters.as_object() {
                Some(map) if !map.is_empty() => tool.parameters.clone(),
                _ => loose_tool_parameters_schema(),
            };
            ToolDefinition {
                server_id: row.id.clone(),
                tool_name: tool.name.clone(),
                model_name: naming::build_mcp_model_name(namespace, &tool.name),
                description: tool.description.clone(),
                parameters,
                origin: ToolOrigin::Mcp,
                exposure,
                approval: ToolApprovalSpec {
                    needs_approval: true,
                    always_ask: false,
                    allow_always: AllowAlways::Persistent,
                },
                stop_turn_on_success: false,
                search_hint: Some(tool.description.clone()),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(server_name: Option<&str>, tool_loading: &str) -> McpServerRow {
        McpServerRow {
            id: "8f14e45f-ceea-467f-a8b1-9c1f0e5b2d3a".into(),
            name: "GitHub".into(),
            transport_json: "{\"kind\":\"http\",\"url\":\"https://example.com/mcp\"}".into(),
            enabled: true,
            is_builtin: false,
            created_at: 1,
            updated_at: 1,
            server_name: server_name.map(str::to_string),
            tool_loading: tool_loading.into(),
            tool_timeout_ms: None,
            startup_timeout_ms: None,
        }
    }

    fn tool(name: &str) -> McpToolInfo {
        McpToolInfo {
            name: name.into(),
            description: format!("{name} 的说明"),
            parameters: serde_json::json!({
                "type": "object",
                "properties": {"q": {"type": "string"}},
                "required": ["q"]
            }),
        }
    }

    #[test]
    fn names_use_server_name_prefix() {
        let definitions = definitions_for_server(&row(Some("github"), "eager"), &[tool("create_issue")]);
        assert_eq!(definitions.len(), 1);
        assert_eq!(definitions[0].model_name, "mcp__github__create_issue");
        assert_eq!(definitions[0].server_id, "8f14e45f-ceea-467f-a8b1-9c1f0e5b2d3a");
        assert_eq!(definitions[0].tool_name, "create_issue");
    }

    #[test]
    fn names_fall_back_to_id_when_server_name_missing() {
        let definitions = definitions_for_server(&row(None, "eager"), &[tool("ping")]);
        assert_eq!(
            definitions[0].model_name,
            "mcp__8f14e45f-ceea-467f-a8b1-9c1f0e5b2d3a__ping"
        );
    }

    #[test]
    fn on_demand_servers_register_deferred_tools() {
        let definitions =
            definitions_for_server(&row(Some("github"), "on-demand"), &[tool("create_issue")]);
        assert_eq!(definitions[0].exposure, ToolExposure::Deferred);
        assert!(definitions[0].exposure.is_deferred());
    }

    #[test]
    fn external_tools_require_approval_but_never_force_it() {
        let definitions = definitions_for_server(&row(Some("github"), "eager"), &[tool("delete_repo")]);
        let approval = definitions[0].approval;
        assert!(approval.needs_approval);
        assert!(!approval.always_ask, "外部服务器无权要求强制逐次审批");
        assert_eq!(approval.allow_always, AllowAlways::Persistent);
        assert!(!definitions[0].stop_turn_on_success);
    }

    #[test]
    fn empty_parameters_fall_back_to_loose_schema() {
        let mut empty = tool("noargs");
        empty.parameters = serde_json::json!({});
        let definitions = definitions_for_server(&row(Some("srv"), "eager"), &[empty]);
        assert_eq!(
            definitions[0].parameters,
            loose_tool_parameters_schema()
        );
    }
}
