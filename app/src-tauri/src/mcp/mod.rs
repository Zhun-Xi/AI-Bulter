//! MCP 接入层：只做外部客户端。
//!
//! 内置 provider（记忆/日程/UI/Echo/tool_search）不经过这里——它们全部在
//! `crate::tools::builtin`，由 `tools::dispatch` 直接分派。`McpManager` 只处理
//! `stdio` 与 `http` 两种真实传输，不再有「伪装成服务器的内置条目」分支。

pub mod config;
pub mod manager;
pub mod store;
pub mod transport;

pub use manager::McpManager;
