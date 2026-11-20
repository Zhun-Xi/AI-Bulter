//! MCP 配置 DTO 与校验：传输方式、输入/视图、连通性测试结果。
//!
//! 传输配置以 JSON 持久化在 `mcp_servers.transport_json`，本模块负责它的双向转换与可读错误。

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::store::mcp_store::McpServerRow;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpEnvVar {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpHeader {
    pub name: String,
    pub value: String,
}

/// 服务器传输方式。序列化后由 `kind` 区分：`stdio` / `http` / `builtin`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum McpTransport {
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: Vec<McpEnvVar>,
    },
    Http {
        url: String,
        #[serde(default)]
        headers: Vec<McpHeader>,
    },
    Builtin {
        provider: String,
    },
}

impl McpTransport {
    pub fn is_builtin(&self) -> bool {
        matches!(self, McpTransport::Builtin { .. })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerInput {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    pub transport: McpTransport,
    #[serde(default)]
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerView {
    pub id: String,
    pub name: String,
    pub transport: McpTransport,
    pub enabled: bool,
    pub is_builtin: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 宽松参数 Schema：MCP 未上报参数定义时，仍允许模型自由传参。
pub fn loose_tool_parameters_schema() -> serde_json::Value {
    serde_json::json!({ "type": "object", "additionalProperties": true })
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolInfo {
    pub name: String,
    pub description: String,
    /// 服务器上报的 JSON Schema 参数定义；旧数据缺失时回退宽松 Schema。
    #[serde(default = "loose_tool_parameters_schema")]
    pub parameters: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerTestResult {
    pub ok: bool,
    pub message: String,
    pub latency_ms: u64,
    #[serde(default)]
    pub tools: Vec<McpToolInfo>,
}

/// 把持久化的 `transport_json` 还原为传输配置；非法 JSON 返回可读错误。
pub fn parse_transport_json(transport_json: &str) -> AppResult<McpTransport> {
    serde_json::from_str(transport_json)
        .map_err(|err| AppError::InvalidInput(format!("MCP 传输配置无法解析: {err}")))
}

/// 把传输配置序列化后写库；正常情况下不会失败。
pub fn transport_to_json(transport: &McpTransport) -> AppResult<String> {
    serde_json::to_string(transport)
        .map_err(|err| AppError::Internal(format!("MCP 传输配置序列化失败: {err}")))
}

impl McpServerRow {
    pub fn to_view(&self) -> AppResult<McpServerView> {
        Ok(McpServerView {
            id: self.id.clone(),
            name: self.name.clone(),
            transport: parse_transport_json(&self.transport_json)?,
            enabled: self.enabled,
            is_builtin: self.is_builtin,
            created_at: self.created_at,
            updated_at: self.updated_at,
        })
    }
}

/// 校验传输配置本身，不涉及名称与数据库。
pub fn validate_transport(transport: &McpTransport) -> AppResult<()> {
    match transport {
        McpTransport::Stdio { command, .. } => {
            if command.trim().is_empty() {
                return Err(AppError::InvalidInput(
                    "stdio 传输的启动命令不能为空".into(),
                ));
            }
        }
        McpTransport::Http { url, .. } => {
            let url = url.trim();
            if !(url.starts_with("http://") || url.starts_with("https://")) {
                return Err(AppError::InvalidInput(
                    "HTTP 传输的地址必须以 http:// 或 https:// 开头".into(),
                ));
            }
        }
        McpTransport::Builtin { provider } => {
            if provider.trim().is_empty() {
                return Err(AppError::InvalidInput("内置 MCP 提供者不能为空".into()));
            }
        }
    }
    Ok(())
}

/// 校验保存请求：名称非空且唯一、传输合法，内置条目只允许启停。
///
/// `existing` 是同 id 的已有行，`all_rows` 用于名称去重（会排除自身）。
pub fn validate_server_input(
    input: &McpServerInput,
    existing: Option<&McpServerRow>,
    all_rows: &[McpServerRow],
) -> AppResult<()> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err(AppError::InvalidInput("MCP 服务器名称不能为空".into()));
    }
    validate_transport(&input.transport)?;

    let duplicated = all_rows.iter().any(|row| {
        Some(row.id.as_str()) != existing.map(|existing| existing.id.as_str())
            && row.name.trim() == name
    });
    if duplicated {
        return Err(AppError::InvalidInput(format!(
            "MCP 服务器名称「{name}」已存在"
        )));
    }

    if let Some(existing) = existing
        && existing.is_builtin
    {
        let stored_name = existing.name.trim();
        if stored_name != name {
            return Err(AppError::InvalidInput(
                "内置 MCP 服务器不允许修改名称".into(),
            ));
        }
        let stored_transport = parse_transport_json(&existing.transport_json)?;
        if stored_transport != input.transport {
            return Err(AppError::InvalidInput(
                "内置 MCP 服务器不允许修改传输方式".into(),
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_row(id: &str, name: &str, is_builtin: bool) -> McpServerRow {
        McpServerRow {
            id: id.to_string(),
            name: name.to_string(),
            transport_json: "{\"kind\":\"http\",\"url\":\"https://example.com/mcp\"}".into(),
            enabled: false,
            is_builtin,
            created_at: 1,
            updated_at: 1,
        }
    }

    fn input(name: &str, transport: McpTransport) -> McpServerInput {
        McpServerInput {
            id: None,
            name: name.to_string(),
            transport,
            enabled: None,
        }
    }

    #[test]
    fn transport_json_round_trips_all_variants() {
        let cases = [
            McpTransport::Stdio {
                command: "npx".into(),
                args: vec!["-y".into(), "@modelcontextprotocol/server-echo".into()],
                env: vec![McpEnvVar {
                    name: "FOO".into(),
                    value: "bar".into(),
                }],
            },
            McpTransport::Http {
                url: "https://example.com/mcp".into(),
                headers: vec![McpHeader {
                    name: "Authorization".into(),
                    value: "Bearer token".into(),
                }],
            },
            McpTransport::Builtin {
                provider: "echo".into(),
            },
        ];
        for transport in cases {
            let json = transport_to_json(&transport).expect("序列化失败");
            let parsed = parse_transport_json(&json).expect("反序列化失败");
            assert_eq!(parsed, transport);
        }

        let value = serde_json::to_value(McpTransport::Builtin {
            provider: "echo".into(),
        })
        .expect("序列化失败");
        assert_eq!(value["kind"], "builtin");
        assert_eq!(value["provider"], "echo");
    }

    #[test]
    fn invalid_transport_json_reports_readable_error() {
        let err = parse_transport_json("not-json").expect_err("非法 JSON 应失败");
        assert!(matches!(err, AppError::InvalidInput(_)));
        assert!(err.to_string().contains("无法解析"));
    }

    #[test]
    fn empty_name_and_command_are_rejected() {
        let transport = McpTransport::Stdio {
            command: "   ".into(),
            args: vec![],
            env: vec![],
        };
        assert!(matches!(
            validate_server_input(&input("   ", transport), None, &[]),
            Err(AppError::InvalidInput(_))
        ));
        let transport = McpTransport::Stdio {
            command: "   ".into(),
            args: vec![],
            env: vec![],
        };
        assert!(matches!(
            validate_server_input(&input("有效名称", transport), None, &[]),
            Err(AppError::InvalidInput(_))
        ));
    }

    #[test]
    fn invalid_http_url_is_rejected() {
        let transport = McpTransport::Http {
            url: "ftp://example.com/mcp".into(),
            headers: vec![],
        };
        let err = validate_server_input(&input("远程服务器", transport), None, &[])
            .expect_err("非法 url 应被拒绝");
        assert!(err.to_string().contains("http://"));
    }

    #[test]
    fn duplicated_name_is_rejected_but_self_is_excluded() {
        let rows = vec![sample_row("srv-1", "同名服务器", false)];
        let transport = McpTransport::Http {
            url: "https://example.com/mcp".into(),
            headers: vec![],
        };
        assert!(matches!(
            validate_server_input(&input("同名服务器", transport.clone()), None, &rows),
            Err(AppError::InvalidInput(_))
        ));

        let mut update = input("同名服务器", transport);
        update.id = Some("srv-1".into());
        assert!(validate_server_input(&update, Some(&rows[0]), &rows).is_ok());
    }

    #[test]
    fn builtin_server_cannot_change_name_or_transport() {
        let existing = sample_row("builtin-echo", "内置 Echo", true);
        let rows = vec![existing.clone()];

        let same_transport = parse_transport_json(&existing.transport_json).expect("解析失败");
        let mut rename = input("改名", same_transport.clone());
        rename.id = Some(existing.id.clone());
        assert!(matches!(
            validate_server_input(&rename, Some(&existing), &rows),
            Err(AppError::InvalidInput(_))
        ));

        let mut change_transport = input(
            "内置 Echo",
            McpTransport::Builtin {
                provider: "echo".into(),
            },
        );
        change_transport.id = Some(existing.id.clone());
        assert!(matches!(
            validate_server_input(&change_transport, Some(&existing), &rows),
            Err(AppError::InvalidInput(_))
        ));

        let mut toggle_only = input("内置 Echo", same_transport);
        toggle_only.id = Some(existing.id.clone());
        toggle_only.enabled = Some(true);
        assert!(validate_server_input(&toggle_only, Some(&existing), &rows).is_ok());
    }

    #[test]
    fn row_to_view_parses_transport() {
        let row = sample_row("srv-1", "服务器", false);
        let view = row.to_view().expect("转换为视图失败");
        assert_eq!(view.id, "srv-1");
        assert_eq!(
            view.transport,
            McpTransport::Http {
                url: "https://example.com/mcp".into(),
                headers: vec![],
            }
        );
        assert!(!view.is_builtin);
    }

    #[test]
    fn tool_info_without_parameters_uses_loose_schema() {
        let info: McpToolInfo = serde_json::from_str(r#"{"name":"echo","description":"回显"}"#)
            .expect("旧数据应能解析");
        assert_eq!(info.parameters, loose_tool_parameters_schema());
    }
}
