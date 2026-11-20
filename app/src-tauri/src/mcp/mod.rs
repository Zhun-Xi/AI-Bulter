//! MCP 接入层：配置 DTO 与校验、rmcp 客户端管理、内置 Echo 执行器。

pub mod builtin_echo;
pub mod config;
pub mod manager;

pub use manager::McpManager;
