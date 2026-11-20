//! 节点状态迁移的唯一入口。
//!
//! 只有 `streaming` 是可变状态；进入终态后不再允许改动，
//! 重复写入相同状态视为幂等操作。

use crate::error::{AppError, AppResult};
use crate::store::models::NodeStatus;

/// 校验一次状态迁移是否合法。
///
/// `from = None` 表示新建节点，只允许落到 `complete` 或 `streaming`。
pub fn ensure_transition(from: Option<NodeStatus>, to: NodeStatus) -> AppResult<()> {
    let allowed = match (from, to) {
        (None, NodeStatus::Complete | NodeStatus::Streaming) => true,
        (
            Some(NodeStatus::Streaming),
            NodeStatus::Complete | NodeStatus::Interrupted | NodeStatus::Error,
        ) => true,
        (Some(current), next) => current == next,
        (None, _) => false,
    };
    if allowed {
        return Ok(());
    }
    let from_label = from.map(NodeStatus::as_str).unwrap_or("new");
    Err(AppError::InvalidInput(format!(
        "节点状态不能从 {from_label} 变为 {}",
        to.as_str()
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_initial_and_streaming_terminal_transitions() {
        assert!(ensure_transition(None, NodeStatus::Complete).is_ok());
        assert!(ensure_transition(None, NodeStatus::Streaming).is_ok());
        assert!(ensure_transition(Some(NodeStatus::Streaming), NodeStatus::Complete).is_ok());
        assert!(ensure_transition(Some(NodeStatus::Streaming), NodeStatus::Interrupted).is_ok());
        assert!(ensure_transition(Some(NodeStatus::Streaming), NodeStatus::Error).is_ok());
    }

    #[test]
    fn rejects_terminal_rewrites_and_streaming_restart() {
        assert!(ensure_transition(Some(NodeStatus::Complete), NodeStatus::Streaming).is_err());
        assert!(ensure_transition(Some(NodeStatus::Interrupted), NodeStatus::Error).is_err());
        assert!(ensure_transition(None, NodeStatus::Interrupted).is_err());
        assert!(ensure_transition(Some(NodeStatus::Complete), NodeStatus::Complete).is_ok());
    }
}
