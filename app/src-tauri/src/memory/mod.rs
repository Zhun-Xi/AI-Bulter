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

use crate::tools::naming;

pub use service::{
    CreateMemoryInput, DeleteMemoryResult, EvidenceSearchHit, MemoryListQuery,
    MemorySearchOutcome, MemoryService, UpdateMemoryInput,
};

/// 内置记忆库的 MCP 服务器 id，与迁移预置条目保持一致。
pub const BUILTIN_MEMORY_SERVER_ID: &str = "builtin-memory";

/// 该 server id 是否指向内置记忆库（供 Agent 判断记忆提示词开关，避免在 agent 中硬编码插件 id）。
pub fn is_builtin_memory_server_id(server_id: &str) -> bool {
    server_id == BUILTIN_MEMORY_SERVER_ID
}

/// 旁路工具：执行完即可结束本轮，不需要把结果再交给模型。
pub fn is_side_effect_tool(server_id: &str, tool_name: &str) -> bool {
    server_id == BUILTIN_MEMORY_SERVER_ID
        && matches!(tool_name, "add_memory" | "update_memory" | "delete_memory")
}

/// 检索工具：模型需要结果才能继续回答，走正常工具循环。
pub fn is_retrieval_tool(server_id: &str, tool_name: &str) -> bool {
    server_id == BUILTIN_MEMORY_SERVER_ID
        && matches!(tool_name, "search_memory" | "list_memories" | "search_evidence")
}

/// 强制逐次审批：忽略长期 `allow` 规则。
pub fn is_force_approval_tool(server_id: &str, tool_name: &str) -> bool {
    server_id == BUILTIN_MEMORY_SERVER_ID && tool_name == "delete_memory"
}

/// 模型可见名是否指向删除记忆工具（命令层据此跳过长期规则写入）。
pub fn is_delete_memory_model_name(model_name: &str) -> bool {
    model_name == naming::build_model_name(BUILTIN_MEMORY_SERVER_ID, "delete_memory")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn side_effect_tools_are_write_and_delete_only() {
        for tool in ["add_memory", "update_memory", "delete_memory"] {
            assert!(is_side_effect_tool(BUILTIN_MEMORY_SERVER_ID, tool));
            assert!(!is_retrieval_tool(BUILTIN_MEMORY_SERVER_ID, tool));
        }
        for tool in ["search_memory", "list_memories", "search_evidence", "echo"] {
            assert!(!is_side_effect_tool(BUILTIN_MEMORY_SERVER_ID, tool));
        }
        assert!(!is_side_effect_tool("builtin-echo", "add_memory"));
    }

    #[test]
    fn retrieval_tools_are_read_only() {
        for tool in ["search_memory", "list_memories", "search_evidence"] {
            assert!(is_retrieval_tool(BUILTIN_MEMORY_SERVER_ID, tool));
            assert!(!is_force_approval_tool(BUILTIN_MEMORY_SERVER_ID, tool));
        }
        assert!(!is_retrieval_tool("other-server", "search_memory"));
    }

    #[test]
    fn only_delete_memory_requires_forced_approval() {
        assert!(is_force_approval_tool(
            BUILTIN_MEMORY_SERVER_ID,
            "delete_memory"
        ));
        for tool in [
            "add_memory",
            "update_memory",
            "search_memory",
            "list_memories",
            "search_evidence",
        ] {
            assert!(!is_force_approval_tool(BUILTIN_MEMORY_SERVER_ID, tool));
        }
        assert!(!is_force_approval_tool("builtin-echo", "delete_memory"));
    }

    #[test]
    fn delete_memory_model_name_is_recognized() {
        assert!(is_delete_memory_model_name("builtin-memory__delete_memory"));
        assert!(!is_delete_memory_model_name("builtin-memory__add_memory"));
        assert!(!is_delete_memory_model_name("builtin-echo__delete_memory"));
    }
}
