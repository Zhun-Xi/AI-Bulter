//! MCP stdio 传输：桌面端通过子进程标准输入输出连接 MCP 服务器。
//!
//! 移动端不允许运行通用子进程型 MCP，统一在这里拒绝；上层校验与运行时兜底共用
//! `MOBILE_UNSUPPORTED_MESSAGE` 和 `is_supported`。

use rmcp::RoleClient;
use rmcp::ServiceExt;
use rmcp::service::RunningService;
use rmcp::transport::TokioChildProcess;
use tokio::process::Command;

use crate::error::{AppError, AppResult};
use crate::platform::PlatformSupport;

pub const MOBILE_UNSUPPORTED_MESSAGE: &str =
    "移动端不支持 stdio 本地 MCP（无法启动通用子进程），请改用 HTTP MCP 服务器";

/// stdio 是否在当前平台可用。
pub fn is_supported(platform: PlatformSupport) -> bool {
    platform.stdio_supported()
}

pub async fn connect(
    name: &str,
    command: &str,
    args: &[String],
    env: &[(String, String)],
    cwd: Option<&str>,
    platform: PlatformSupport,
) -> AppResult<RunningService<RoleClient, ()>> {
    if !is_supported(platform) {
        return Err(AppError::InvalidInput(MOBILE_UNSUPPORTED_MESSAGE.into()));
    }

    let mut child = Command::new(command);
    child.args(args);
    for (key, value) in env {
        child.env(key, value);
    }
    if let Some(cwd) = cwd.map(str::trim).filter(|dir| !dir.is_empty()) {
        child.current_dir(cwd);
    }
    let transport = TokioChildProcess::new(child).map_err(|err| {
        AppError::Mcp(format!(
            "启动 MCP 服务器「{}」命令 `{}` 失败: {err}",
            name, command
        ))
    })?;
    ().serve(transport)
        .await
        .map_err(|err| AppError::Mcp(format!("初始化 MCP 服务器「{}」失败: {err}", name)))
}
