//! MCP 客户端管理：按服务器懒连接、缓存工具目录、调用工具与关闭清理。
//!
//! 连接复用参考 Codex `connection_manager`：同一服务器只保留一条连接，
//! 配置变更/启停时由上层调用 `invalidate` 丢弃缓存，下次使用时重新连接。

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use rmcp::RoleClient;
use rmcp::ServiceExt;
use rmcp::model::CallToolRequestParams;
use rmcp::service::RunningService;
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use rmcp::transport::{StreamableHttpClientTransport, TokioChildProcess};
use serde_json::Value;
use tokio::process::Command;
use tokio::sync::Mutex;

use crate::error::{AppError, AppResult};
use crate::mcp::builtin_echo;
use crate::mcp::config::{
    McpServerTestResult, McpToolInfo, McpTransport, loose_tool_parameters_schema,
    parse_transport_json,
};
use crate::store::mcp_store::McpServerRow;

/// 建立连接（含初始化握手）的超时。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// 单次工具调用 / 列工具的超时。
const CALL_TIMEOUT: Duration = Duration::from_secs(60);
/// 首次连接失败后的重试次数（不含首次）。
const CONNECT_RETRIES: usize = 1;
const RETRY_DELAY: Duration = Duration::from_millis(300);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);

struct Connection {
    client: RunningService<RoleClient, ()>,
    tools: Vec<McpToolInfo>,
    /// 区分「工具目录为空」与「尚未拉取」，避免空目录被反复刷新。
    tools_loaded: bool,
}

struct ToolCallFailure {
    error: AppError,
    /// 传输/协议层失败时丢弃连接缓存；工具自身报错时连接仍然可用。
    invalidate_connection: bool,
}

pub struct McpManager {
    connections: Arc<Mutex<HashMap<String, Connection>>>,
}

impl Default for McpManager {
    fn default() -> Self {
        Self::new()
    }
}

impl McpManager {
    pub fn new() -> Self {
        Self {
            connections: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// 列出服务器工具并缓存目录；内置服务器不建立真实连接。
    pub async fn list_tools(&self, server: &McpServerRow) -> AppResult<Vec<McpToolInfo>> {
        let transport = parse_transport_json(&server.transport_json)?;
        if let McpTransport::Builtin { provider } = &transport {
            return builtin_tools(provider);
        }

        let mut connections = self.connections.lock().await;
        if !connections.contains_key(&server.id) {
            let connection = connect_with_retry(server).await?;
            connections.insert(server.id.clone(), connection);
        }

        let load_outcome = {
            let connection = connections
                .get_mut(&server.id)
                .expect("连接刚插入，必然存在");
            if connection.tools_loaded {
                Ok(())
            } else {
                load_tool_catalog(connection, server).await
            }
        };
        if let Err(err) = load_outcome {
            // 目录拉取失败说明连接已不可用，移除缓存以便下次重连。
            connections.remove(&server.id);
            return Err(err);
        }

        let connection = connections.get(&server.id).expect("缓存刚被保留");
        Ok(connection.tools.clone())
    }

    /// 调用服务器工具，返回模型的文本结果。
    pub async fn call_tool(
        &self,
        server: &McpServerRow,
        tool_name: &str,
        arguments: Value,
    ) -> AppResult<String> {
        let transport = parse_transport_json(&server.transport_json)?;
        if let McpTransport::Builtin { provider } = &transport {
            return call_builtin(provider, tool_name, &arguments);
        }

        let arguments = match arguments {
            Value::Null => serde_json::Map::new(),
            Value::Object(map) => map,
            _ => {
                return Err(AppError::InvalidInput("工具参数必须是 JSON 对象".into()));
            }
        };

        let mut connections = self.connections.lock().await;
        if !connections.contains_key(&server.id) {
            let connection = connect_with_retry(server).await?;
            connections.insert(server.id.clone(), connection);
        }

        let outcome = {
            let connection = connections
                .get_mut(&server.id)
                .expect("连接刚插入，必然存在");
            invoke_tool(connection, tool_name, arguments).await
        };
        match outcome {
            Ok(text) => Ok(text),
            Err(failure) => {
                if failure.invalidate_connection {
                    connections.remove(&server.id);
                }
                Err(failure.error)
            }
        }
    }

    /// 连通性测试：连接并列出工具，失败返回可读原因而不是抛错。
    pub async fn test_server(&self, server: &McpServerRow) -> McpServerTestResult {
        let started = Instant::now();
        match self.list_tools(server).await {
            Ok(tools) => McpServerTestResult {
                ok: true,
                message: format!("连接成功，共 {} 个工具", tools.len()),
                latency_ms: started.elapsed().as_millis() as u64,
                tools,
            },
            Err(err) => McpServerTestResult {
                ok: false,
                message: humanize_mcp_error(server, &err.to_string()),
                latency_ms: started.elapsed().as_millis() as u64,
                tools: Vec::new(),
            },
        }
    }

    /// 丢弃某服务器的连接与工具目录缓存。同步命令层调用，清理放到后台任务。
    pub fn invalidate(&self, server_id: &str) {
        let connections = Arc::clone(&self.connections);
        let server_id = server_id.to_string();
        match tokio::runtime::Handle::try_current() {
            Ok(handle) => {
                handle.spawn(async move {
                    let mut connections = connections.lock().await;
                    if connections.remove(&server_id).is_some() {
                        tracing::debug!(server_id = %server_id, "已清理 MCP 连接缓存");
                    }
                });
            }
            Err(_) => {
                match connections.try_lock() {
                    Ok(mut connections) => {
                        if connections.remove(&server_id).is_some() {
                            tracing::debug!(server_id = %server_id, "已清理 MCP 连接缓存");
                        }
                    }
                    Err(_) => {
                        // 连接正在被某个调用占用：保留缓存会读到旧配置，这里至少留痕。
                        tracing::warn!(
                            server_id = %server_id,
                            "MCP 连接正在使用中，缓存未能立即清理"
                        );
                    }
                }
            }
        }
    }

    /// 关闭全部连接。连接对象被移除后由 rmcp 的 Drop 关闭后台任务与子进程。
    pub async fn shutdown_all(&self) {
        let entries: Vec<(String, Connection)> = {
            let mut connections = self.connections.lock().await;
            connections.drain().collect()
        };
        for (server_id, mut connection) in entries {
            match tokio::time::timeout(SHUTDOWN_TIMEOUT, connection.client.close()).await {
                Ok(Ok(_)) => tracing::debug!(server_id = %server_id, "MCP 连接已关闭"),
                Ok(Err(err)) => {
                    tracing::warn!(server_id = %server_id, error = %err, "关闭 MCP 连接失败");
                }
                Err(_) => {
                    tracing::warn!(server_id = %server_id, "关闭 MCP 连接超时");
                }
            }
        }
    }
}

/// 把 MCP 底层错误翻译成用户能处置的中文，并剥离 Rust 泛型类型名。
///
/// rmcp 的 `Transport::name()` 默认返回 `std::any::type_name::<Self>()`，
/// 于是错误链里会出现 `WorkerTransport<StreamableHttpClientWorker<Client>>`
/// 这类对用户毫无意义的长串。这里按失败类型给出可执行建议。
fn humanize_mcp_error(server: &McpServerRow, raw: &str) -> String {
    let lower = raw.to_lowercase();
    let target = describe_server_target(server);

    let is_connect_issue = ["error sending request", "connection", "connect", "dns", "timed out"]
        .iter()
        .any(|marker| lower.contains(marker));
    if is_connect_issue {
        return format!("无法连接 {target}，请检查地址是否可达、网络是否正常后重试");
    }
    if lower.contains("401") || lower.contains("unauthorized") {
        return format!("连接 {target} 被拒绝（401），请检查请求头里的鉴权信息");
    }
    if lower.contains("403") || lower.contains("forbidden") {
        return format!("连接 {target} 被拒绝（403），请确认账号权限");
    }
    if lower.contains("404") {
        return format!("{target} 没有找到 MCP 端点（404），请确认地址路径是否正确");
    }

    format!("连接 {target} 失败：{}", strip_rust_type_names(raw))
}

/// 服务器对人类可读的定位描述：名称 + 地址/命令。
fn describe_server_target(server: &McpServerRow) -> String {
    match crate::mcp::config::parse_transport_json(&server.transport_json) {
        Ok(crate::mcp::config::McpTransport::Http { url, .. }) => {
            format!("「{}」（{url}）", server.name)
        }
        Ok(crate::mcp::config::McpTransport::Stdio { command, .. }) => {
            format!("「{}」（命令 {command}）", server.name)
        }
        _ => format!("「{}」", server.name),
    }
}

/// 去掉 `WorkerTransport<...>`、`[rmcp::...]` 这类 Rust 类型与模块路径噪音。
fn strip_rust_type_names(raw: &str) -> String {
    // 1) 去掉方括号内的 transport 全名。
    let mut text = String::new();
    let mut depth = 0usize;
    for character in raw.chars() {
        match character {
            '[' => depth += 1,
            ']' => depth = depth.saturating_sub(1),
            _ if depth > 0 => {}
            _ => text.push(character),
        }
    }
    // 2) 去掉带尖括号的泛型片段（可能嵌套，按深度扫描）。
    let mut cleaned = String::new();
    let mut generic_depth = 0usize;
    for character in text.chars() {
        match character {
            '<' => generic_depth += 1,
            '>' => generic_depth = generic_depth.saturating_sub(1),
            _ if generic_depth > 0 => {}
            _ => cleaned.push(character),
        }
    }
    // 3) 去掉残留的连续空白与首尾的冒号/逗号。
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.trim_matches(|c: char| c == ':' || c == ',' || c.is_whitespace())
        .to_string()
}

fn builtin_tools(provider: &str) -> AppResult<Vec<McpToolInfo>> {    if provider == crate::memory::builtin_mcp::PROVIDER {
        return Ok(crate::memory::builtin_mcp::tool_infos());
    }
    if provider == crate::schedule::builtin_mcp::PROVIDER {
        return Ok(crate::schedule::builtin_mcp::tool_infos());
    }
    if provider == builtin_echo::PROVIDER {
        return Ok(vec![builtin_echo::tool_info()]);
    }
    Err(AppError::InvalidInput(format!(
        "不支持的内置 MCP 提供者: {provider}"
    )))
}

fn call_builtin(provider: &str, tool_name: &str, arguments: &Value) -> AppResult<String> {
    if provider == crate::memory::builtin_mcp::PROVIDER {
        return Err(AppError::Mcp(
            "内置记忆工具需通过 Agent 工具执行器调用".into(),
        ));
    }
    if provider == crate::schedule::builtin_mcp::PROVIDER {
        return Err(AppError::Mcp(
            "内置日程工具需通过 Agent 工具执行器调用".into(),
        ));
    }
    if provider != builtin_echo::PROVIDER {
        return Err(AppError::InvalidInput(format!(
            "不支持的内置 MCP 提供者: {provider}"
        )));
    }
    if tool_name != builtin_echo::TOOL_NAME {
        return Err(AppError::InvalidInput(format!(
            "内置 Echo 不支持工具 {tool_name}"
        )));
    }
    builtin_echo::execute(arguments).map_err(AppError::Mcp)
}

async fn connect_with_retry(server: &McpServerRow) -> AppResult<Connection> {
    let mut last_error: Option<AppError> = None;
    for attempt in 0..=CONNECT_RETRIES {
        let outcome = tokio::time::timeout(CONNECT_TIMEOUT, connect_once(server)).await;
        match outcome {
            Ok(Ok(connection)) => return Ok(connection),
            Ok(Err(err)) => {
                tracing::warn!(
                    server_id = %server.id,
                    attempt = attempt + 1,
                    error = %err,
                    "连接 MCP 服务器失败"
                );
                last_error = Some(err);
            }
            Err(_) => {
                tracing::warn!(
                    server_id = %server.id,
                    attempt = attempt + 1,
                    "连接 MCP 服务器超时"
                );
                last_error = Some(AppError::Mcp(format!(
                    "连接 MCP 服务器「{}」超时（{} 秒）",
                    server.name,
                    CONNECT_TIMEOUT.as_secs()
                )));
            }
        }
        if attempt < CONNECT_RETRIES {
            tokio::time::sleep(RETRY_DELAY).await;
        }
    }
    Err(last_error
        .unwrap_or_else(|| AppError::Mcp(format!("连接 MCP 服务器「{}」失败", server.name))))
}

async fn connect_once(server: &McpServerRow) -> AppResult<Connection> {
    let transport = parse_transport_json(&server.transport_json)?;
    let client: RunningService<RoleClient, ()> = match transport {
        McpTransport::Stdio { command, args, env } => {
            let mut child = Command::new(&command);
            child.args(&args);
            for variable in &env {
                child.env(&variable.name, &variable.value);
            }
            let transport = TokioChildProcess::new(child).map_err(|err| {
                AppError::Mcp(format!(
                    "启动 MCP 服务器「{}」命令 `{command}` 失败: {err}",
                    server.name
                ))
            })?;
            ().serve(transport).await.map_err(|err| {
                AppError::Mcp(format!("初始化 MCP 服务器「{}」失败: {err}", server.name))
            })?
        }
        McpTransport::Http { url, headers } => {
            let config = http_transport_config(server, &url, &headers)?;
            let transport = StreamableHttpClientTransport::from_config(config);
            ().serve(transport).await.map_err(|err| {
                AppError::Mcp(format!("连接 MCP 服务器「{}」失败: {err}", server.name))
            })?
        }
        McpTransport::Builtin { provider } => {
            return Err(AppError::InvalidInput(format!(
                "内置 MCP 提供者「{provider}」不应建立连接"
            )));
        }
    };
    Ok(Connection {
        client,
        tools: Vec::new(),
        tools_loaded: false,
    })
}

fn http_transport_config(
    server: &McpServerRow,
    url: &str,
    headers: &[crate::mcp::config::McpHeader],
) -> AppResult<StreamableHttpClientTransportConfig> {
    let mut custom_headers = HashMap::new();
    for header in headers {
        let name =
            reqwest::header::HeaderName::from_bytes(header.name.as_bytes()).map_err(|err| {
                AppError::InvalidInput(format!(
                    "MCP 服务器「{}」的请求头名称 `{}` 非法: {err}",
                    server.name, header.name
                ))
            })?;
        let value = reqwest::header::HeaderValue::from_str(&header.value).map_err(|err| {
            AppError::InvalidInput(format!(
                "MCP 服务器「{}」的请求头 `{}` 取值非法: {err}",
                server.name, header.name
            ))
        })?;
        custom_headers.insert(name, value);
    }
    Ok(
        StreamableHttpClientTransportConfig::with_uri(url.to_string())
            .custom_headers(custom_headers),
    )
}

/// 把 rmcp 上报的 input schema 转成工具参数定义；缺失或为空对象时回退宽松 Schema。
fn tool_parameters_from_input_schema(input_schema: &serde_json::Map<String, Value>) -> Value {
    if input_schema.is_empty() {
        return loose_tool_parameters_schema();
    }
    Value::Object(input_schema.clone())
}

async fn load_tool_catalog(connection: &mut Connection, server: &McpServerRow) -> AppResult<()> {
    let outcome = tokio::time::timeout(CALL_TIMEOUT, connection.client.list_tools(None)).await;
    match outcome {
        Ok(Ok(result)) => {
            connection.tools = result
                .tools
                .iter()
                .map(|tool| McpToolInfo {
                    name: tool.name.to_string(),
                    description: tool.description.as_deref().unwrap_or_default().to_string(),
                    parameters: tool_parameters_from_input_schema(tool.input_schema.as_ref()),
                })
                .collect();
            connection.tools_loaded = true;
            Ok(())
        }
        Ok(Err(err)) => Err(AppError::Mcp(format!(
            "列出 MCP 服务器「{}」的工具失败: {err}",
            server.name
        ))),
        Err(_) => Err(AppError::Mcp(format!(
            "列出 MCP 服务器「{}」的工具超时（{} 秒）",
            server.name,
            CALL_TIMEOUT.as_secs()
        ))),
    }
}

async fn invoke_tool(
    connection: &mut Connection,
    tool_name: &str,
    arguments: serde_json::Map<String, Value>,
) -> Result<String, ToolCallFailure> {
    let params = CallToolRequestParams::new(tool_name.to_string()).with_arguments(arguments);
    let outcome = tokio::time::timeout(CALL_TIMEOUT, connection.client.call_tool(params)).await;
    match outcome {
        Ok(Ok(result)) => {
            let text = call_result_text(&result);
            if result.is_error == Some(true) {
                return Err(ToolCallFailure {
                    error: AppError::Mcp(format!("工具 {tool_name} 返回错误: {text}")),
                    invalidate_connection: false,
                });
            }
            Ok(text)
        }
        Ok(Err(err)) => Err(ToolCallFailure {
            error: AppError::Mcp(format!("调用工具 {tool_name} 失败: {err}")),
            invalidate_connection: true,
        }),
        Err(_) => Err(ToolCallFailure {
            error: AppError::Mcp(format!(
                "调用工具 {tool_name} 超时（{} 秒）",
                CALL_TIMEOUT.as_secs()
            )),
            invalidate_connection: true,
        }),
    }
}

fn call_result_text(result: &rmcp::model::CallToolResult) -> String {
    let texts: Vec<String> = result
        .content
        .iter()
        .filter_map(|block| block.as_text().map(|text| text.text.clone()))
        .collect();
    if !texts.is_empty() {
        return texts.join("\n");
    }
    if let Some(structured) = &result.structured_content {
        return structured.to_string();
    }
    serde_json::to_string(&result.content).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: &str, transport_json: &str) -> McpServerRow {
        McpServerRow {
            id: id.to_string(),
            name: format!("服务器-{id}"),
            transport_json: transport_json.to_string(),
            enabled: true,
            is_builtin: false,
            created_at: 1,
            updated_at: 1,
        }
    }

    #[tokio::test]
    async fn builtin_echo_lists_and_executes_without_connection() {
        let manager = McpManager::new();
        let echo_row = row(
            "builtin-echo",
            "{\"kind\":\"builtin\",\"provider\":\"echo\"}",
        );

        let tools = manager.list_tools(&echo_row).await.expect("内置工具应可用");
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name, "echo");

        let text = manager
            .call_tool(&echo_row, "echo", serde_json::json!({ "text": "hi" }))
            .await
            .expect("内置 Echo 应执行成功");
        assert_eq!(text, "hi");

        assert!(
            manager
                .call_tool(&echo_row, "echo", serde_json::json!({}))
                .await
                .is_err()
        );
        assert!(
            manager
                .call_tool(&echo_row, "missing", serde_json::json!({}))
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn builtin_test_server_reports_tool_and_ok() {
        let manager = McpManager::new();
        let echo_row = row(
            "builtin-echo",
            "{\"kind\":\"builtin\",\"provider\":\"echo\"}",
        );
        let result = manager.test_server(&echo_row).await;
        assert!(result.ok);
        assert_eq!(result.tools.len(), 1);
        assert_eq!(result.tools[0].name, "echo");
    }

    #[tokio::test]
    async fn builtin_memory_lists_six_tools_without_connection() {
        let manager = McpManager::new();
        let memory_row = row(
            "builtin-memory",
            "{\"kind\":\"builtin\",\"provider\":\"memory\"}",
        );

        let tools = manager.list_tools(&memory_row).await.expect("内置工具应可用");
        assert_eq!(tools.len(), 6);
        let names: Vec<&str> = tools.iter().map(|tool| tool.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "search_memory",
                "list_memories",
                "search_evidence",
                "add_memory",
                "update_memory",
                "delete_memory",
            ]
        );

        let result = manager.test_server(&memory_row).await;
        assert!(result.ok);
        assert_eq!(result.tools.len(), 6);

        let err = manager
            .call_tool(&memory_row, "search_memory", serde_json::json!({ "query": "x" }))
            .await
            .expect_err("内置记忆工具不由 MCP 管理器执行");
        assert!(matches!(err, AppError::Mcp(_)));
        assert!(err.to_string().contains("Agent 工具执行器"));
    }

    #[tokio::test]
    async fn unknown_builtin_provider_is_rejected() {
        let manager = McpManager::new();
        let unknown = row("builtin-unknown", "{\"kind\":\"builtin\",\"provider\":\"nope\"}");
        let err = manager.list_tools(&unknown).await.expect_err("未知提供者应报错");
        assert!(matches!(err, AppError::InvalidInput(_)));
    }

    #[tokio::test]
    async fn failed_stdio_connection_reports_readable_error() {
        let manager = McpManager::new();
        let broken = row(
            "broken",
            "{\"kind\":\"stdio\",\"command\":\"ai-bulter-missing-command-xyz\"}",
        );
        let err = manager
            .list_tools(&broken)
            .await
            .expect_err("不存在的命令应连接失败");
        assert!(matches!(err, AppError::Mcp(_)), "错误类型应为 Mcp");
        assert!(!err.to_string().is_empty());

        let result = manager.test_server(&broken).await;
        assert!(!result.ok);
        assert!(!result.message.is_empty());
    }

    #[tokio::test]
    async fn invalid_transport_json_is_reported_before_connecting() {
        let manager = McpManager::new();
        let broken = row("bad", "{not json");
        let err = manager
            .list_tools(&broken)
            .await
            .expect_err("非法配置应报错");
        assert!(matches!(err, AppError::InvalidInput(_)));
    }

    #[tokio::test]
    async fn shutdown_all_clears_cached_connections() {
        let manager = McpManager::new();
        manager.shutdown_all().await;
        assert!(manager.connections.lock().await.is_empty());
    }

    #[test]
    fn humanize_mcp_error_strips_rust_generics_and_guides_user() {
        let row = McpServerRow {
            id: "srv".into(),
            name: "测试服务器".into(),
            transport_json: "{\"kind\":\"http\",\"url\":\"http://127.0.0.1:9/mcp\"}".into(),
            enabled: true,
            is_builtin: false,
            created_at: 1,
            updated_at: 1,
        };
        let raw = "MCP 操作失败: 连接 MCP 服务器「测试服务器」失败: Send message error                    Transport [rmcp::transport::worker::WorkerTransport<rmcp::transport::streamable_http_client::StreamableHttpClientWorker<reqwest::async_impl::client::Client>>]                    error: Client error: error sending request for url (http://127.0.0.1:9/mcp),                    when send initialize request";
        let message = humanize_mcp_error(&row, raw);

        assert!(!message.contains("WorkerTransport"), "{message}");
        assert!(!message.contains("reqwest"), "{message}");
        assert!(message.contains("127.0.0.1:9"), "应保留地址帮助定位: {message}");
        assert!(message.contains("请检查"), "应给出可执行建议: {message}");
    }

    #[test]
    fn strip_rust_type_names_removes_generics_and_brackets() {
        assert_eq!(
            strip_rust_type_names("Transport [Foo<Bar<Baz>>] error: boom"),
            "Transport error: boom"
        );
    }

    #[test]
    fn input_schema_is_passed_through_as_tool_parameters() {
        let schema = serde_json::json!({
            "type": "object",
            "properties": { "text": { "type": "string" } },
            "required": ["text"]
        });
        let object = schema.as_object().expect("schema 应为对象").clone();
        assert_eq!(tool_parameters_from_input_schema(&object), schema);
    }

    #[test]
    fn empty_input_schema_falls_back_to_loose_parameters() {
        let object = serde_json::Map::new();
        assert_eq!(
            tool_parameters_from_input_schema(&object),
            loose_tool_parameters_schema()
        );
    }
}
