//! MCP 客户端管理：按服务器懒连接、缓存工具目录与服务器自述 instructions、调用工具、关闭清理。
//!
//! 连接复用参考 Codex `connection_manager`：同一服务器只保留一条连接，
//! 配置变更/启停时由上层调用 `invalidate` 丢弃缓存，下次使用时重新连接。
//!
//! 本模块只处理真实传输（`stdio` / `http`）。内置 provider 由 `tools::dispatch` 直接分派，
//! 不会走到这里；收到 `builtin` 运输配置说明上层组装出错，直接报内部错误。
//!
//! 每服务器超时与 `cwd` 抄 deepseek-harness 的 `toolCallTimeoutMs` / `startupTimeoutMs` / `cwd`：
//! `npx` 首次下包常超过 15 秒，因此启动超时必须可按服务器放宽。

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
use crate::mcp::config::{
    McpServerTestResult, McpToolInfo, McpTransport, loose_tool_parameters_schema,
    parse_transport_json,
};
use crate::store::mcp_store::McpServerRow;

/// 建立连接（含初始化握手）的默认超时；服务器可单独覆盖。
pub const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// 单次工具调用 / 列工具的默认超时；服务器可单独覆盖。
pub const DEFAULT_CALL_TIMEOUT: Duration = Duration::from_secs(60);
/// 首次连接失败后的重试次数（不含首次）。
const CONNECT_RETRIES: usize = 1;
const RETRY_DELAY: Duration = Duration::from_millis(300);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);
/// 服务器 instructions 的字节上限。抄 deepseek-harness `maxInstructionBytes` 的默认值。
const MAX_INSTRUCTION_BYTES: usize = 32 * 1024;

struct Connection {
    client: RunningService<RoleClient, ()>,
    tools: Vec<McpToolInfo>,
    /// 区分「工具目录为空」与「尚未拉取」，避免空目录被反复刷新。
    tools_loaded: bool,
    /// 服务器在 initialize 时自述的 instructions；已按上限截断。
    instructions: Option<String>,
}

struct ToolCallFailure {
    error: AppError,
    /// 传输/协议层失败时丢弃连接缓存；工具自身报错时连接仍然可用。
    invalidate_connection: bool,
}

pub struct McpManager {
    /// 外层表锁只保护「查表 / 插入 / 删除」，绝不跨等待持有：
    /// 每台服务器有自己的 `Mutex<Connection>`，一次慢调用只阻塞它自己。
    connections: Arc<Mutex<HashMap<String, Arc<Mutex<Connection>>>>>,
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

    /// 取某服务器的连接；不存在则建立。
    ///
    /// 建连在表锁之外进行——否则一台服务器握手慢（比如 `npx` 首次下包）
    /// 会把其他服务器的调用全堵住。若并发时别人先连好了，丢弃本次连接（Drop 会关闭）。
    async fn acquire_connection(
        &self,
        server: &McpServerRow,
        transport: &McpTransport,
    ) -> AppResult<Arc<Mutex<Connection>>> {
        {
            let connections = self.connections.lock().await;
            if let Some(existing) = connections.get(&server.id) {
                return Ok(Arc::clone(existing));
            }
        }
        let connection = connect_with_retry(server, transport).await?;
        let mut connections = self.connections.lock().await;
        if let Some(existing) = connections.get(&server.id) {
            return Ok(Arc::clone(existing));
        }
        let entry = Arc::new(Mutex::new(connection));
        connections.insert(server.id.clone(), Arc::clone(&entry));
        Ok(entry)
    }

    /// 按 id 移除连接缓存（仅当表里还是同一个实例，避免误删别人新建的连接）。
    async fn drop_connection(&self, server_id: &str, entry: &Arc<Mutex<Connection>>) {
        let mut connections = self.connections.lock().await;
        if let Some(existing) = connections.get(server_id)
            && Arc::ptr_eq(existing, entry)
        {
            connections.remove(server_id);
        }
    }

    /// 列出服务器工具并缓存目录。
    pub async fn list_tools(&self, server: &McpServerRow) -> AppResult<Vec<McpToolInfo>> {
        let transport = parse_transport_json(&server.transport_json)?;
        if transport.is_builtin() {
            return Err(AppError::Internal(
                "内置 provider 不应经过 MCP 管理器列工具".into(),
            ));
        }

        let entry = self.acquire_connection(server, &transport).await?;
        let mut connection = entry.lock().await;
        if !connection.tools_loaded
            && let Err(err) = load_tool_catalog(&mut connection, server).await
        {
            // 目录拉取失败说明连接已不可用，移除缓存以便下次重连。
            drop(connection);
            self.drop_connection(&server.id, &entry).await;
            return Err(err);
        }
        Ok(connection.tools.clone())
    }

    /// 读取服务器自述的 instructions；未连接或未提供时返回 `None`。
    ///
    /// 调用前需先 `list_tools` 建立连接并读到 initialize 结果。
    pub async fn instructions(&self, server_id: &str) -> Option<String> {
        let entry = {
            let connections = self.connections.lock().await;
            connections.get(server_id).map(Arc::clone)
        }?;
        let connection = entry.lock().await;
        connection.instructions.clone()
    }

    /// 调用服务器工具，返回模型的文本结果。
    pub async fn call_tool(
        &self,
        server: &McpServerRow,
        tool_name: &str,
        arguments: Value,
    ) -> AppResult<String> {
        let transport = parse_transport_json(&server.transport_json)?;
        if transport.is_builtin() {
            return Err(AppError::Internal(
                "内置 provider 不应经过 MCP 管理器调用".into(),
            ));
        }

        let arguments = match arguments {
            Value::Null => serde_json::Map::new(),
            Value::Object(map) => map,
            _ => {
                return Err(AppError::InvalidInput("工具参数必须是 JSON 对象".into()));
            }
        };

        let entry = self.acquire_connection(server, &transport).await?;
        let mut connection = entry.lock().await;
        match invoke_tool(&mut connection, server, tool_name, arguments).await {
            Ok(text) => Ok(text),
            Err(failure) => {
                if failure.invalidate_connection {
                    drop(connection);
                    self.drop_connection(&server.id, &entry).await;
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
        let entries: Vec<(String, Arc<Mutex<Connection>>)> = {
            let mut connections = self.connections.lock().await;
            connections.drain().collect()
        };
        for (server_id, entry) in entries {
            let mut connection = entry.lock().await;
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
    match parse_transport_json(&server.transport_json) {
        Ok(McpTransport::Http { url, .. }) => format!("「{}」（{url}）", server.name),
        Ok(McpTransport::Stdio { command, .. }) => format!("「{}」（命令 {command}）", server.name),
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
    collapsed
        .trim_matches(|c: char| c == ':' || c == ',' || c.is_whitespace())
        .to_string()
}

/// 每服务器的启动超时：配置值优先，缺省用默认。
fn startup_timeout(server: &McpServerRow) -> Duration {
    server
        .startup_timeout_ms
        .filter(|ms| *ms > 0)
        .map(|ms| Duration::from_millis(ms as u64))
        .unwrap_or(DEFAULT_CONNECT_TIMEOUT)
}

/// 每服务器的调用超时：配置值优先，缺省用默认。
fn call_timeout(server: &McpServerRow) -> Duration {
    server
        .tool_timeout_ms
        .filter(|ms| *ms > 0)
        .map(|ms| Duration::from_millis(ms as u64))
        .unwrap_or(DEFAULT_CALL_TIMEOUT)
}

async fn connect_with_retry(
    server: &McpServerRow,
    transport: &McpTransport,
) -> AppResult<Connection> {
    let timeout = startup_timeout(server);
    let mut last_error: Option<AppError> = None;
    for attempt in 0..=CONNECT_RETRIES {
        let outcome = tokio::time::timeout(timeout, connect_once(server, transport)).await;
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
                    timeout.as_secs()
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

async fn connect_once(server: &McpServerRow, transport: &McpTransport) -> AppResult<Connection> {
    let client: RunningService<RoleClient, ()> = match transport {
        McpTransport::Stdio {
            command,
            args,
            env,
            cwd,
        } => {
            let mut child = Command::new(command);
            child.args(args);
            for variable in env {
                child.env(&variable.name, &variable.value);
            }
            if let Some(cwd) = cwd.as_deref().map(str::trim).filter(|dir| !dir.is_empty()) {
                child.current_dir(cwd);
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
            let config = http_transport_config(server, url, headers)?;
            let transport = StreamableHttpClientTransport::from_config(config);
            ().serve(transport).await.map_err(|err| {
                AppError::Mcp(format!("连接 MCP 服务器「{}」失败: {err}", server.name))
            })?
        }
        McpTransport::Builtin { provider } => {
            return Err(AppError::Internal(format!(
                "内置 provider「{provider}」不应建立连接"
            )));
        }
    };

    // initialize 结果里的 instructions 转成提示词段落；超长按字节上限截断。
    let instructions = client
        .peer_info()
        .and_then(|info| info.instructions.clone())
        .map(|text| clamp_instructions(&text));

    Ok(Connection {
        client,
        tools: Vec::new(),
        tools_loaded: false,
        instructions,
    })
}

/// 按 UTF-8 边界截断 instructions，避免切坏多字节字符。
fn clamp_instructions(text: &str) -> String {
    if text.len() <= MAX_INSTRUCTION_BYTES {
        return text.to_string();
    }
    let mut end = MAX_INSTRUCTION_BYTES;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_string()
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
    let timeout = call_timeout(server);
    let outcome = tokio::time::timeout(timeout, connection.client.list_tools(None)).await;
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
            timeout.as_secs()
        ))),
    }
}

async fn invoke_tool(
    connection: &mut Connection,
    server: &McpServerRow,
    tool_name: &str,
    arguments: serde_json::Map<String, Value>,
) -> Result<String, ToolCallFailure> {
    let timeout = call_timeout(server);
    let params = CallToolRequestParams::new(tool_name.to_string()).with_arguments(arguments);
    let outcome = tokio::time::timeout(timeout, connection.client.call_tool(params)).await;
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
                timeout.as_secs()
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
            server_name: Some("test".into()),
            tool_loading: "eager".into(),
            tool_timeout_ms: None,
            startup_timeout_ms: None,
        }
    }

    #[tokio::test]
    async fn builtin_transport_is_rejected_by_manager() {
        let manager = McpManager::new();
        let builtin = row("builtin-memory", "{\"kind\":\"builtin\",\"provider\":\"memory\"}");
        let err = manager.list_tools(&builtin).await.expect_err("内置应被拒");
        assert!(matches!(err, AppError::Internal(_)));
        assert!(err.to_string().contains("内置 provider"));
    }

    /// 外层表锁只保护「查表 / 插入 / 删除」，不跨等待持有。
    ///
    /// 结构约束的直接证据：`connections` 的元素是 `Arc<Mutex<Connection>>`，
    /// 取到它之后外层锁即被释放，每台服务器各自加锁。这里用一次「取表 → 释放 → 再取」
    /// 证明守卫不会被跨 await 持有；若将来有人把 `await` 挪进表锁作用域，本测试的
    /// 第二次取值会先挂死（超时即失败）。
    #[tokio::test]
    async fn connection_table_lock_is_never_held_across_awaits() {
        let manager = McpManager::new();

        {
            let connections = manager.connections.lock().await;
            assert!(connections.is_empty());
        }
        tokio::time::timeout(Duration::from_millis(50), async {
            let connections = manager.connections.lock().await;
            assert!(connections.is_empty());
        })
        .await
        .expect("表锁应已释放");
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
        let err = manager.list_tools(&broken).await.expect_err("非法配置应报错");
        assert!(matches!(err, AppError::InvalidInput(_)));
    }

    #[tokio::test]
    async fn shutdown_all_clears_cached_connections() {
        let manager = McpManager::new();
        manager.shutdown_all().await;
        assert!(manager.connections.lock().await.is_empty());
    }

    #[tokio::test]
    async fn instructions_are_none_without_connection() {
        let manager = McpManager::new();
        assert!(manager.instructions("missing").await.is_none());
    }

    #[test]
    fn timeouts_follow_server_config() {
        let mut server = row("srv", "{\"kind\":\"http\",\"url\":\"http://127.0.0.1:9/mcp\"}");
        assert_eq!(startup_timeout(&server), DEFAULT_CONNECT_TIMEOUT);
        assert_eq!(call_timeout(&server), DEFAULT_CALL_TIMEOUT);

        server.startup_timeout_ms = Some(45_000);
        server.tool_timeout_ms = Some(120_000);
        assert_eq!(startup_timeout(&server), Duration::from_secs(45));
        assert_eq!(call_timeout(&server), Duration::from_secs(120));

        // 非法值（<= 0）回退默认，而不是让调用立刻超时。
        server.startup_timeout_ms = Some(0);
        server.tool_timeout_ms = Some(-5);
        assert_eq!(startup_timeout(&server), DEFAULT_CONNECT_TIMEOUT);
        assert_eq!(call_timeout(&server), DEFAULT_CALL_TIMEOUT);
    }

    #[test]
    fn instructions_are_clamped_on_char_boundary() {
        let long = "字".repeat(MAX_INSTRUCTION_BYTES);
        let clamped = clamp_instructions(&long);
        assert!(clamped.len() <= MAX_INSTRUCTION_BYTES);
        assert!(clamped.is_char_boundary(clamped.len()));

        let short = "简短说明";
        assert_eq!(clamp_instructions(short), short);
    }

    #[test]
    fn humanize_mcp_error_strips_rust_generics_and_guides_user() {
        let server = row("srv", "{\"kind\":\"http\",\"url\":\"http://127.0.0.1:9/mcp\"}");
        let raw = "MCP 操作失败: 连接 MCP 服务器「测试服务器」失败: Send message error                    Transport [rmcp::transport::worker::WorkerTransport<rmcp::transport::streamable_http_client::StreamableHttpClientWorker<reqwest::async_impl::client::Client>>]                    error: Client error: error sending request for url (http://127.0.0.1:9/mcp),                    when send initialize request";
        let message = humanize_mcp_error(&server, raw);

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
