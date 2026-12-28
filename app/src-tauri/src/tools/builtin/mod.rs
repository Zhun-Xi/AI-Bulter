//! 内置 provider：把工具定义、审批策略、执行入口、提示词段落收在同一个模块里。
//!
//! 每个 provider 一个文件，导出：
//! - `tool_definitions()`：工具定义（含 exposure / approval / stop_turn_on_success）；
//! - `prompt_sections()`：它向系统提示词贡献的段落；
//! - `execute_tool()`：符合统一执行签名的进程内执行入口。
//!
//! 新增内置能力 = 新建一个文件 + 在本模块的 `pub mod` 与 `BUILTIN_CAPABILITIES`
//! 里各加一行。元信息、工具定义、提示词段落与执行分派全部只认这张表，
//! 其它模块不再各自按 provider 写 match。

pub mod echo;
pub mod memory;
pub mod schedule;
pub mod time;
pub mod tool_search;
pub mod ui;

use std::future::Future;
use std::pin::Pin;

use serde_json::Value;

use crate::prompt::section::PromptSection;
use crate::tools::definition::{BuiltinProvider, ToolCallResult, ToolDefinition};

/// 一次内置工具执行的上下文：全部由 `tools::dispatch` 统一构造。
pub struct BuiltinExecuteContext<'a> {
    pub state: &'a crate::AppState,
    pub memory_context: &'a crate::memory::models::MemoryTurnContext,
    pub registry: &'a mut crate::tools::registry::ToolRegistry,
    pub now_ms: i64,
}

/// 统一执行函数返回的 future。成功内容由 `dispatch` 统一截断。
pub type BuiltinExecuteFuture<'a> =
    Pin<Box<dyn Future<Output = Result<ToolCallResult, String>> + Send + 'a>>;

/// 统一执行函数签名：按工具名与参数执行，返回工具结果或可读错误。
pub type BuiltinExecuteFn = for<'a, 'b, 'c> fn(
    &'a mut BuiltinExecuteContext<'b>,
    &'c str,
    Value,
) -> BuiltinExecuteFuture<'a>;

/// provider 的开关形态。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToggleMode {
    /// 产品形态本身，恒在，不进 `mcp_servers` 表（UI、工具检索）。
    AlwaysOn,
    /// 在 `mcp_servers` 表里有预置条目，由用户开关（记忆、日程、echo）。
    Toggleable,
}

/// 一条内置能力的完整登记：元信息 + 三个统一入口。
pub struct BuiltinCapability {
    pub provider: BuiltinProvider,
    /// `transport_json` 里的 `provider` 取值；也是该内置能力唯一的字符串名字。
    pub provider_str: &'static str,
    pub toggle_mode: ToggleMode,
    pub tool_definitions: fn() -> Vec<ToolDefinition>,
    pub prompt_sections: fn() -> Vec<PromptSection>,
    pub execute: BuiltinExecuteFn,
}

/// 内置服务器 id 的统一派生规则：`builtin-<provider_str>`。
///
/// 例如 `memory` → `builtin-memory`、`tool_search` → `builtin-tool_search`。
/// 服务器 id 与工具名前缀只此一处推导，不再在各模块里重复写字符串。
pub fn server_id_of(provider_str: &str) -> String {
    format!("builtin-{provider_str}")
}

/// 全部内置能力的唯一登记表；顺序即遍历顺序（注册表另行稳定排序）。
pub const BUILTIN_CAPABILITIES: &[BuiltinCapability] = &[
    BuiltinCapability {
        provider: BuiltinProvider::Memory,
        provider_str: "memory",
        toggle_mode: ToggleMode::Toggleable,
        tool_definitions: memory::tool_definitions,
        prompt_sections: memory::prompt_sections,
        execute: memory::execute_tool,
    },
    BuiltinCapability {
        provider: BuiltinProvider::Schedule,
        provider_str: "schedule",
        toggle_mode: ToggleMode::Toggleable,
        tool_definitions: schedule::tool_definitions,
        prompt_sections: schedule::prompt_sections,
        execute: schedule::execute_tool,
    },
    BuiltinCapability {
        provider: BuiltinProvider::Ui,
        provider_str: "ui",
        toggle_mode: ToggleMode::AlwaysOn,
        tool_definitions: ui::tool_definitions,
        prompt_sections: ui::prompt_sections,
        execute: ui::execute_tool,
    },
    BuiltinCapability {
        provider: BuiltinProvider::Echo,
        provider_str: "echo",
        toggle_mode: ToggleMode::Toggleable,
        tool_definitions: echo::tool_definitions,
        prompt_sections: echo::prompt_sections,
        execute: echo::execute_tool,
    },
    BuiltinCapability {
        provider: BuiltinProvider::Time,
        provider_str: "time",
        toggle_mode: ToggleMode::AlwaysOn,
        tool_definitions: time::tool_definitions,
        prompt_sections: time::prompt_sections,
        execute: time::execute_tool,
    },
    BuiltinCapability {
        provider: BuiltinProvider::ToolSearch,
        provider_str: "tool_search",
        toggle_mode: ToggleMode::AlwaysOn,
        tool_definitions: tool_search::tool_definitions,
        prompt_sections: tool_search::prompt_sections,
        execute: tool_search::execute_tool,
    },
];

/// 按 provider 查登记项；枚举与登记表必须一一对应。
pub fn capability_of(provider: BuiltinProvider) -> &'static BuiltinCapability {
    BUILTIN_CAPABILITIES
        .iter()
        .find(|capability| capability.provider == provider)
        .expect("内置能力登记表缺少 provider")
}

/// 按内置工具集条目 id（`builtin-<provider_str>`）取统一工具集（工具 + 提示词段落）。
pub fn tool_set_by_id(server_id: &str) -> Option<crate::tools::ToolSet> {
    let capability = BUILTIN_CAPABILITIES
        .iter()
        .find(|cap| server_id_of(cap.provider_str) == server_id)?;
    Some(crate::tools::ToolSet {
        id: server_id.to_string(),
        origin: crate::tools::definition::ToolOrigin::Builtin,
        tools: (capability.tool_definitions)(),
        prompt_sections: (capability.prompt_sections)(),
    })
}

/// 收集所有内置 provider 的提示词段落。
pub fn prompt_sections() -> Vec<PromptSection> {
    let mut sections = Vec::new();
    for capability in BUILTIN_CAPABILITIES {
        sections.extend((capability.prompt_sections)());
    }
    sections
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_covers_every_provider_once() {
        let providers: Vec<BuiltinProvider> = BUILTIN_CAPABILITIES
            .iter()
            .map(|capability| capability.provider)
            .collect();
        assert_eq!(providers.len(), 6);
        for provider in [
            BuiltinProvider::Memory,
            BuiltinProvider::Schedule,
            BuiltinProvider::Ui,
            BuiltinProvider::Echo,
            BuiltinProvider::Time,
            BuiltinProvider::ToolSearch,
        ] {
            assert_eq!(
                providers
                    .iter()
                    .filter(|candidate| **candidate == provider)
                    .count(),
                1,
                "{provider:?} 应在登记表中恰好出现一次"
            );
        }
    }

    #[test]
    fn provider_strings_are_unique() {
        let mut provider_strs: Vec<&str> = BUILTIN_CAPABILITIES
            .iter()
            .map(|capability| capability.provider_str)
            .collect();
        provider_strs.sort();
        provider_strs.dedup();
        assert_eq!(provider_strs.len(), BUILTIN_CAPABILITIES.len());
    }

    #[test]
    fn toggle_mode_matches_is_toggleable() {
        for provider in [
            BuiltinProvider::Memory,
            BuiltinProvider::Schedule,
            BuiltinProvider::Ui,
            BuiltinProvider::Echo,
            BuiltinProvider::Time,
            BuiltinProvider::ToolSearch,
        ] {
            let capability = capability_of(provider);
            assert_eq!(
                provider.is_toggleable(),
                capability.toggle_mode == ToggleMode::Toggleable
            );
        }
    }

    #[test]
    fn collected_sections_equal_sum_of_providers() {
        let expected: usize = BUILTIN_CAPABILITIES
            .iter()
            .map(|capability| (capability.prompt_sections)().len())
            .sum();
        assert_eq!(prompt_sections().len(), expected);
        assert!(expected > 0, "至少要包含记忆与按需目录段落");
    }

    #[test]
    fn provider_metadata_reads_from_registry() {
        assert_eq!(
            BuiltinProvider::Memory.server_id(),
            "builtin-memory"
        );
        assert_eq!(capability_of(BuiltinProvider::Ui).provider_str, "ui");
    }

    #[test]
    fn server_id_is_derived_from_provider_str() {
        for capability in BUILTIN_CAPABILITIES {
            assert_eq!(
                capability.provider.server_id(),
                format!("builtin-{}", capability.provider_str)
            );
        }
    }
}
