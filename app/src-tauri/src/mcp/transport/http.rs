//! MCP HTTP（streamable-http）传输：通过 HTTP 端点连接远程或本机 HTTP MCP 服务器。

use std::collections::HashMap;

use rmcp::RoleClient;
use rmcp::ServiceExt;
use rmcp::service::RunningService;
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;

use crate::error::{AppError, AppResult};
use crate::mcp::config::McpHeader;

pub fn transport_config(
    server_name: &str,
    url: &str,
    headers: &[McpHeader],
) -> AppResult<StreamableHttpClientTransportConfig> {
    let mut custom_headers = HashMap::new();
    for header in headers {
        let name = reqwest::header::HeaderName::from_bytes(header.name.as_bytes()).map_err(|err| {
            AppError::InvalidInput(format!(
                "MCP 服务器「{}」的请求头名称 `{}` 非法: {err}",
                server_name, header.name
            ))
        })?;
        let value = reqwest::header::HeaderValue::from_str(&header.value).map_err(|err| {
            AppError::InvalidInput(format!(
                "MCP 服务器「{}」的请求头 `{}` 取值非法: {err}",
                server_name, header.name
            ))
        })?;
        custom_headers.insert(name, value);
    }
    Ok(StreamableHttpClientTransportConfig::with_uri(url.to_string())
        .custom_headers(custom_headers))
}

pub async fn connect(
    name: &str,
    url: &str,
    headers: &[McpHeader],
) -> AppResult<RunningService<RoleClient, ()>> {
    let config = transport_config(name, url, headers)?;
    let transport = StreamableHttpClientTransport::from_config(config);
    ().serve(transport)
        .await
        .map_err(|err| AppError::Mcp(format!("连接 MCP 服务器「{}」失败: {err}", name)))
}
