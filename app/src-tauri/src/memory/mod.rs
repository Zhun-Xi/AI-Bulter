//! 记忆模块：DTO、持久化仓储、向量模型、业务服务与原始依据。

pub mod builtin_mcp;
pub mod embedder;
pub mod evidence;
pub mod hash;
pub mod models;
pub mod prompt;
pub mod recall;
pub mod remote_embedder;
pub mod retrieval;
pub mod service;
pub mod store;
pub mod vector;

pub use service::{
    CreateMemoryInput, DeleteMemoryResult, EvidenceSearchHit, MemoryListQuery,
    MemorySearchOutcome, MemoryService, UpdateMemoryInput,
};

/// 内置记忆库的 MCP 服务器 id，与迁移预置条目保持一致。
pub const BUILTIN_MEMORY_SERVER_ID: &str = "builtin-memory";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_memory_server_id_matches_migration() {
        assert_eq!(BUILTIN_MEMORY_SERVER_ID, "builtin-memory");
    }
}
