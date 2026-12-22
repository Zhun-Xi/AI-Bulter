//! MCP 配置 DTO 与校验：传输方式、加载策略、输入/视图、连通性测试结果。
//!
//! 传输配置以 JSON 持久化在 `mcp_servers.transport_json`，本模块负责它的双向转换与可读错误。
//!
//! `McpTransport` 保留 `builtin` 变体只为「读得懂既有数据」与「前端能渲染内置卡片」；
//! `McpManager` 不接受它——内置 provider 的分派全部在 `tools::builtin`，管理器一旦收到
//! `Builtin` 就直接报内部错误，而不是像以前那样在三个方法里各写一次早退分支。

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::store::mcp_store::McpServerRow;
use crate::tools::BuiltinProvider;

/// MCP 服务器名（模型可见工具名的命名空间）的合法字符与长度。
///
/// 抄 deepseek-harness 的 `SERVER_NAME_PATTERN`：它必须是稳定、可读、且能安全拼进
/// `mcp__<server>__<tool>` 的短标识，因此不允许空格、点号与中文。
pub const SERVER_NAME_PATTERN: &str = "^[A-Za-z0-9_-]{1,32}$";

/// 工具加载策略。抄 deepseek-harness 的 `toolLoading`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ToolLoading {
    /// 工具直接进入本轮 tools 段。
    #[serde(rename = "eager")]
    Eager,
    /// 工具登记为 Deferred，模型先经 `tool_search` 取得 schema 再调用。
    #[serde(rename = "on-demand")]
    OnDemand,
}

impl ToolLoading {
    pub fn as_str(self) -> &'static str {
        match self {
            ToolLoading::Eager => "eager",
            ToolLoading::OnDemand => "on-demand",
        }
    }

    /// 数据库列值转枚举；未知值按 `eager` 处理，避免旧库/手改数据阻断启动。
    pub fn from_db(value: &str) -> Self {
        match value {
            "on-demand" => ToolLoading::OnDemand,
            _ => ToolLoading::Eager,
        }
    }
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
        /// 子进程工作目录；`None` 时继承宿主进程当前目录。
        #[serde(default)]
        cwd: Option<String>,
    },
    Http {
        url: String,
        #[serde(default)]
        headers: Vec<McpHeader>,
    },
    /// 内置 provider：进程内执行，不建立任何连接。
    Builtin {
        provider: String,
    },
}

impl McpTransport {
    pub fn is_builtin(&self) -> bool {
        matches!(self, McpTransport::Builtin { .. })
    }

    /// 内置 provider 的枚举；非内置返回 `None`。
    pub fn builtin_provider(&self) -> Option<BuiltinProvider> {
        match self {
            McpTransport::Builtin { provider } => BuiltinProvider::from_provider(provider),
            _ => None,
        }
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
    /// 工具名前缀；内置条目忽略该字段，外部服务器留空时由 id 兜底。
    #[serde(default)]
    pub server_name: Option<String>,
    #[serde(default)]
    pub tool_loading: Option<ToolLoading>,
    #[serde(default)]
    pub tool_timeout_ms: Option<i64>,
    #[serde(default)]
    pub startup_timeout_ms: Option<i64>,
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
    pub server_name: Option<String>,
    pub tool_loading: ToolLoading,
    pub tool_timeout_ms: Option<i64>,
    pub startup_timeout_ms: Option<i64>,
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
            server_name: self.server_name.clone(),
            tool_loading: ToolLoading::from_db(&self.tool_loading),
            tool_timeout_ms: self.tool_timeout_ms,
            startup_timeout_ms: self.startup_timeout_ms,
        })
    }

    /// 工具名命名空间：外部服务器用 `server_name`，缺省回退到 `id`。
    ///
    /// 内置条目 `server_name` 恒为 `None`，因此 `builtin-memory` 等既有工具名保持不变，
    /// `tool_approval_rules` 的键与历史 `protocol_messages` 都不需要迁移。
    pub fn name_namespace(&self) -> &str {
        self.server_name.as_deref().unwrap_or(&self.id)
    }

    pub fn tool_loading_value(&self) -> ToolLoading {
        ToolLoading::from_db(&self.tool_loading)
    }
}

/// 校验服务器名：非空、字符集与长度合法。
///
/// 只在「不是内置条目」时调用；内置条目的命名空间由 `server_id` 固定给出。
pub fn validate_server_name(server_name: &str) -> AppResult<String> {
    let trimmed = server_name.trim();
    if trimmed.is_empty() {
        return Err(AppError::InvalidInput("MCP 服务器短名不能为空".into()));
    }
    let valid = trimmed.len() <= 32
        && trimmed
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '_' || character == '-');
    if !valid {
        return Err(AppError::InvalidInput(
            "MCP 服务器短名只能包含字母、数字、下划线与连字符，且不超过 32 个字符".into(),
        ));
    }
    Ok(trimmed.to_string())
}

/// 校验传输配置本身，不涉及名称与数据库。
pub fn validate_transport(transport: &McpTransport) -> AppResult<()> {
    match transport {
        McpTransport::Stdio { command, cwd, .. } => {
            if command.trim().is_empty() {
                return Err(AppError::InvalidInput(
                    "stdio 传输的启动命令不能为空".into(),
                ));
            }
            if let Some(cwd) = cwd.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
                let path = std::path::Path::new(cwd);
                if !path.is_dir() {
                    return Err(AppError::InvalidInput(format!(
                        "stdio 传输的工作目录不存在或不是目录: {cwd}"
                    )));
                }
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

/// 校验超时设置：给定时必须为正。
fn validate_timeouts(input: &McpServerInput) -> AppResult<()> {
    for (label, value) in [
        ("工具调用超时", input.tool_timeout_ms),
        ("启动超时", input.startup_timeout_ms),
    ] {
        if let Some(ms) = value
            && ms <= 0
        {
            return Err(AppError::InvalidInput(format!("{label}必须是正整数毫秒")));
        }
    }
    Ok(())
}

/// 校验保存请求：名称非空且唯一、短名合法且唯一、传输合法；内置条目只允许启停。
///
/// `existing` 是同 id 的已有行，`all_rows` 用于名称与短名去重（会排除自身）。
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
    validate_timeouts(input)?;

    let duplicated = all_rows.iter().any(|row| {
        Some(row.id.as_str()) != existing.map(|existing| existing.id.as_str())
            && row.name.trim() == name
    });
    if duplicated {
        return Err(AppError::InvalidInput(format!(
            "MCP 服务器名称「{name}」已存在"
        )));
    }

    if !input.transport.is_builtin() {
        // 外部服务器必须有可读短名：它就是模型看到的工具名前缀。
        let server_name = validate_server_name(
            input
                .server_name
                .as_deref()
                .unwrap_or_default(),
        )?;
        let duplicated_name = all_rows.iter().any(|row| {
            Some(row.id.as_str()) != existing.map(|existing| existing.id.as_str())
                && row.server_name.as_deref() == Some(server_name.as_str())
        });
        if duplicated_name {
            return Err(AppError::InvalidInput(format!(
                "MCP 服务器短名「{server_name}」已存在"
            )));
        }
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
        if input.server_name.as_deref().is_some_and(|value| !value.trim().is_empty()) {
            return Err(AppError::InvalidInput(
                "内置 MCP 服务器不允许设置短名".into(),
            ));
        }
        if input
            .tool_loading
            .is_some_and(|loading| loading != ToolLoading::Eager)
        {
            return Err(AppError::InvalidInput(
                "内置 MCP 服务器不支持按需加载".into(),
            ));
        }
        if input.tool_timeout_ms.is_some() || input.startup_timeout_ms.is_some() {
            return Err(AppError::InvalidInput(
                "内置 MCP 服务器不支持自定义超时".into(),
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_row(id: &str, name: &str, is_builtin: bool) -> McpServerRow {
        // 内置条目的传输在库里就是 builtin；只有外部条目才带真实 transport。
        let transport_json = if is_builtin {
            "{\"kind\":\"builtin\",\"provider\":\"echo\"}"
        } else {
            "{\"kind\":\"http\",\"url\":\"https://example.com/mcp\"}"
        };
        McpServerRow {
            id: id.to_string(),
            name: name.to_string(),
            transport_json: transport_json.into(),
            enabled: false,
            is_builtin,
            created_at: 1,
            updated_at: 1,
            server_name: None,
            tool_loading: "eager".into(),
            tool_timeout_ms: None,
            startup_timeout_ms: None,
        }
    }

    fn input(name: &str, transport: McpTransport) -> McpServerInput {
        McpServerInput {
            id: None,
            name: name.to_string(),
            transport,
            enabled: None,
            server_name: None,
            tool_loading: None,
            tool_timeout_ms: None,
            startup_timeout_ms: None,
        }
    }

    fn http_transport() -> McpTransport {
        McpTransport::Http {
            url: "https://example.com/mcp".into(),
            headers: vec![],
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
                cwd: Some("/tmp/work".into()),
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
    fn stdio_without_cwd_deserializes_from_legacy_json() {
        let transport =
            parse_transport_json("{\"kind\":\"stdio\",\"command\":\"node\"}").expect("旧数据应可解析");
        assert_eq!(
            transport,
            McpTransport::Stdio {
                command: "node".into(),
                args: vec![],
                env: vec![],
                cwd: None,
            }
        );
    }

    #[test]
    fn invalid_transport_json_reports_readable_error() {
        let err = serde_json::from_str::<McpTransport>("not-json").expect_err("非法 JSON 应失败");
        assert!(!err.to_string().is_empty());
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
            cwd: None,
        };
        assert!(matches!(
            validate_server_input(&input("   ", transport), None, &[]),
            Err(AppError::InvalidInput(_))
        ));
        let transport = McpTransport::Stdio {
            command: "   ".into(),
            args: vec![],
            env: vec![],
            cwd: None,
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
        let mut request = input("远程服务器", transport);
        request.server_name = Some("remote".into());
        let err = validate_server_input(&request, None, &[]).expect_err("非法 url 应被拒绝");
        assert!(err.to_string().contains("http://"));
    }

    #[test]
    fn external_server_requires_valid_server_name() {
        let request = input("远程服务器", http_transport());
        let err = validate_server_input(&request, None, &[]).expect_err("缺短名应被拒");
        assert!(err.to_string().contains("短名"));

        let mut bad = input("远程服务器", http_transport());
        bad.server_name = Some("非法 名字".into());
        assert!(validate_server_input(&bad, None, &[]).is_err());

        let mut ok = input("远程服务器", http_transport());
        ok.server_name = Some("my-server_1".into());
        assert!(validate_server_input(&ok, None, &[]).is_ok());
    }

    #[test]
    fn duplicated_server_name_is_rejected() {
        let mut existing = sample_row("srv-1", "已存在", false);
        existing.server_name = Some("taken".into());
        let rows = vec![existing];

        let mut request = input("新服务器", http_transport());
        request.server_name = Some("taken".into());
        let err = validate_server_input(&request, None, &rows).expect_err("短名重复应被拒");
        assert!(err.to_string().contains("taken"));
    }

    #[test]
    fn non_positive_timeouts_are_rejected() {
        let mut request = input("服务器", http_transport());
        request.server_name = Some("srv".into());
        request.tool_timeout_ms = Some(0);
        assert!(validate_server_input(&request, None, &[]).is_err());
    }

    #[test]
    fn duplicated_name_is_rejected_but_self_is_excluded() {
        let rows = vec![sample_row("srv-1", "同名服务器", false)];
        let mut request = input("同名服务器", http_transport());
        request.server_name = Some("srv-1-name".into());
        assert!(matches!(
            validate_server_input(&request, None, &rows),
            Err(AppError::InvalidInput(_))
        ));

        let mut update = input("同名服务器", http_transport());
        update.id = Some("srv-1".into());
        update.server_name = Some("srv-1-name".into());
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

        // 换一个 provider 才是「改传输方式」；同名 provider 属于合法保存。
        let mut change_transport = input(
            "内置 Echo",
            McpTransport::Builtin {
                provider: "memory".into(),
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
    fn builtin_server_rejects_external_only_fields() {
        let existing = sample_row("builtin-echo", "内置 Echo", true);
        let rows = vec![existing.clone()];
        let transport = parse_transport_json(&existing.transport_json).expect("解析失败");

        let mut with_name = input("内置 Echo", transport.clone());
        with_name.id = Some(existing.id.clone());
        with_name.server_name = Some("echo".into());
        assert!(validate_server_input(&with_name, Some(&existing), &rows).is_err());

        let mut with_timeout = input("内置 Echo", transport.clone());
        with_timeout.id = Some(existing.id.clone());
        with_timeout.tool_timeout_ms = Some(1000);
        assert!(validate_server_input(&with_timeout, Some(&existing), &rows).is_err());

        let mut on_demand = input("内置 Echo", transport);
        on_demand.id = Some(existing.id.clone());
        on_demand.tool_loading = Some(ToolLoading::OnDemand);
        assert!(validate_server_input(&on_demand, Some(&existing), &rows).is_err());
    }

    #[test]
    fn row_to_view_parses_transport_and_new_fields() {
        let mut row = sample_row("srv-1", "服务器", false);
        row.server_name = Some("remote".into());
        row.tool_loading = "on-demand".into();
        row.tool_timeout_ms = Some(120_000);
        row.startup_timeout_ms = Some(30_000);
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
        assert_eq!(view.server_name.as_deref(), Some("remote"));
        assert_eq!(view.tool_loading, ToolLoading::OnDemand);
        assert_eq!(view.tool_timeout_ms, Some(120_000));
        assert_eq!(view.startup_timeout_ms, Some(30_000));
    }

    #[test]
    fn row_name_namespace_falls_back_to_id() {
        let row = sample_row("builtin-memory", "内置记忆库", true);
        assert_eq!(row.name_namespace(), "builtin-memory");

        let mut named = sample_row("uuid-1", "外部", false);
        named.server_name = Some("remote".into());
        assert_eq!(named.name_namespace(), "remote");
    }

    #[test]
    fn tool_info_without_parameters_uses_loose_schema() {
        let info: McpToolInfo = serde_json::from_str(r#"{"name":"echo","description":"回显"}"#)
            .expect("旧数据应能解析");
        assert_eq!(info.parameters, loose_tool_parameters_schema());
    }

    #[test]
    fn unknown_tool_loading_falls_back_to_eager() {
        assert_eq!(ToolLoading::from_db("whatever"), ToolLoading::Eager);
        assert_eq!(ToolLoading::from_db("on-demand"), ToolLoading::OnDemand);
    }
}
