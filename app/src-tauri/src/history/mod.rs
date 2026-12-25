//! 全历史列表：排序索引维护与键集分页查询。
//!
//! 数据权威仍是 `conversations` / `conversation_nodes`；本模块只维护
//! `history_round_links` 定位链接，查询时实时读取标题与节点内容。

pub mod index;
pub mod query;

#[cfg(test)]
mod tests;

pub use index::{
    HISTORY_INDEX_VERSION, HISTORY_INDEX_VERSION_KEY, ensure_bootstrapped, reconcile_all,
    reconcile_conversation,
};
pub use query::{DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT, list_history_rounds};
