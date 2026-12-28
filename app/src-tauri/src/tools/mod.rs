//! 工具层：定义、注册表、投影、意图、分派、审批声明与内置 provider。
//!
//! 本层是工具的唯一权威：登记哪些工具、每个工具怎么执行、要声明什么审批策略、
//! 向提示词贡献哪些段落，全部在这里决定。`agent` 层只负责轮次控制、流式时序与落库顺序。

pub mod approval;
pub mod builtin;
pub mod external;
pub mod definition;
pub mod dispatch;
pub mod intent;
pub mod naming;
pub mod projection;
pub mod registry;
pub mod toolset;

pub use definition::{
    AllowAlways, BuiltinProvider, ToolApprovalSpec, ToolDefinition, ToolExposure, ToolOrigin,
};
pub use registry::{ToolRegistry, VisibleTools};
pub use toolset::ToolSet;
