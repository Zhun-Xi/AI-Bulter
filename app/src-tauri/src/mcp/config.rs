//! MCP 配置 DTO 与校验：传输方式、输入/视图、连通性测试结果。
//!
//! 外部 MCP 插件的传输配置以 JSON 持久化在 `plugins.mcp_transport_json`，
//! 本模块负责它与传输配置的双向转换与可读错误。

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};

/// 外部 MCP 管理器需要的轻量服务器描述（来自 `plugins` 表）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpServerConfig {
    pub id: String,
    pub name: String,
    pub transport_json: String,
}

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

/// 校验传输配置本身，不涉及名称与数据库。
/// `Builtin` 仅作为历史/展示兼容值保留；外部 MCP 插件应由 [`validate_external_transport`] 拒绝。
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

/// 外部 MCP 插件只允许 stdio / http 传输；内置传输由插件进程内适配器提供。
pub fn validate_external_transport(transport: &McpTransport) -> AppResult<()> {
    if transport.is_builtin() {
        return Err(AppError::InvalidInput(
            "外部 MCP 插件仅支持 stdio 或 http 传输".into(),
        ));
    }
    validate_transport(transport)
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn empty_stdio_command_and_builtin_provider_are_rejected() {
        let transport = McpTransport::Stdio {
            command: "   ".into(),
            args: vec![],
            env: vec![],
        };
        assert!(matches!(
            validate_transport(&transport),
            Err(AppError::InvalidInput(_))
        ));

        let builtin = McpTransport::Builtin {
            provider: "  ".into(),
        };
        assert!(matches!(
            validate_transport(&builtin),
            Err(AppError::InvalidInput(_))
        ));
    }

    #[test]
    fn invalid_http_url_is_rejected() {
        let transport = McpTransport::Http {
            url: "ftp://example.com/mcp".into(),
            headers: vec![],
        };
        let err = validate_transport(&transport).expect_err("非法 url 应被拒绝");
        assert!(err.to_string().contains("http://"));
    }

    #[test]
    fn external_transport_only_allows_stdio_and_http() {
        let builtin = McpTransport::Builtin {
            provider: "echo".into(),
        };
        assert!(matches!(
            validate_external_transport(&builtin),
            Err(AppError::InvalidInput(_))
        ));
        assert!(
            validate_external_transport(&McpTransport::Stdio {
                command: "npx".into(),
                args: vec![],
                env: vec![],
            })
            .is_ok()
        );
        assert!(
            validate_external_transport(&McpTransport::Http {
                url: "https://example.com/mcp".into(),
                headers: vec![],
            })
            .is_ok()
        );
    }

    #[test]
    fn mcp_server_input_accepts_camel_case_ipc_args() {
        let input: McpServerInput = serde_json::from_str(
            r#"{"name":"远程","transport":{"kind":"http","url":"https://example.com/mcp"},"enabled":true}"#,
        )
        .expect("旧 IPC 参数应可解析");
        assert_eq!(input.name, "远程");
        assert_eq!(input.enabled, Some(true));
        assert!(matches!(input.transport, McpTransport::Http { .. }));
    }

    #[test]
    fn tool_info_without_parameters_uses_loose_schema() {
        let info: McpToolInfo = serde_json::from_str(r#"{"name":"echo","description":"回显"}"#)
            .expect("旧数据应能解析");
        assert_eq!(info.parameters, loose_tool_parameters_schema());
    }
}
