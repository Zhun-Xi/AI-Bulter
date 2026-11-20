//! 工具层：工具定义、模型可见名规范化与注册表。
//!
//! 本层只处理"定义"，不负责连接 MCP 服务器，也不执行工具。

pub mod definitions;
pub mod naming;
pub mod registry;
