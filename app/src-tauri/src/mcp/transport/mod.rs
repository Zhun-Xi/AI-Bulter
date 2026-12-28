//! MCP 传输抽象：stdio 与 http 各自独立模块，`McpManager` 只通过 `connect` 拿客户端，
//! 不再直接关心子进程或 HTTP 配置细节。
//!
//! - stdio：桌面端专属，移动端由 `stdio` 模块显式拒绝；
//! - http：所有平台可用；
//! - `builtin` 传输不属于外部 MCP，传入直接报内部错误。

pub mod http;
pub mod stdio;

use rmcp::RoleClient;
use rmcp::service::RunningService;

use crate::error::{AppError, AppResult};
use crate::mcp::config::{McpTransport, parse_transport_json};
use crate::platform::PlatformSupport;

/// 已建立的 MCP 客户端连接。
pub type McpClient = RunningService<RoleClient, ()>;

/// 根据传输类型建立连接（使用编译期当前平台能力）。
pub async fn connect(
    name: &str,
    transport: &McpTransport,
) -> AppResult<McpClient> {
    connect_with_platform(name, transport, PlatformSupport::current()).await
}

/// 指定平台能力建立连接（便于单元测试模拟移动端）。
pub async fn connect_with_platform(
    name: &str,
    transport: &McpTransport,
    platform: PlatformSupport,
) -> AppResult<McpClient> {
    match transport {
        McpTransport::Stdio {
            command,
            args,
            env,
            cwd,
        } => {
            let env_pairs: Vec<(String, String)> = env
                .iter()
                .map(|item| (item.name.clone(), item.value.clone()))
                .collect();
            stdio::connect(
                name,
                command,
                args,
                &env_pairs,
                cwd.as_deref(),
                platform,
            )
            .await
        }
        McpTransport::Http { url, headers } => http::connect(name, url, headers).await,
        McpTransport::Builtin { provider } => Err(AppError::Internal(format!(
            "内置 provider「{provider}」不应建立连接"
        ))),
    }
}

/// 服务器对人类可读的定位描述：名称 + 地址/命令。
pub fn describe_target(server_name: &str, transport_json: &str) -> String {
    match parse_transport_json(transport_json) {
        Ok(McpTransport::Http { url, .. }) => format!("「{}」（{url}）", server_name),
        Ok(McpTransport::Stdio { command, .. }) => {
            format!("「{}」（命令 {command}）", server_name)
        }
        _ => format!("「{}」", server_name),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn describe_target_formats_http_and_stdio() {
        assert_eq!(
            describe_target(
                "远程",
                "{\"kind\":\"http\",\"url\":\"https://example.com/mcp\"}"
            ),
            "「远程」（https://example.com/mcp）"
        );
        assert_eq!(
            describe_target("本地", "{\"kind\":\"stdio\",\"command\":\"npx\"}"),
            "「本地」（命令 npx）"
        );
    }

    #[tokio::test]
    async fn stdio_is_rejected_on_mobile() {
        let transport = McpTransport::Stdio {
            command: "node".into(),
            args: Vec::new(),
            env: Vec::new(),
            cwd: None,
        };
        let err = connect_with_platform("本地", &transport, PlatformSupport::mobile())
            .await
            .expect_err("移动端 stdio 必须被拒绝");
        assert!(err.to_string().contains("移动端不支持 stdio"));
    }

    #[tokio::test]
    async fn builtin_transport_never_connects() {
        let transport = McpTransport::Builtin {
            provider: "memory".into(),
        };
        assert!(
            connect_with_platform("内置", &transport, PlatformSupport::desktop())
                .await
                .is_err()
        );
    }
}
