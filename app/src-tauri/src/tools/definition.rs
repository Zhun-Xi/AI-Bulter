//! 工具定义与调用 DTO：注册表的元素、调用入参、执行结果。
//!
//! 结构照抄三家参照的共识形状：
//! - `ToolExposure{Direct,Deferred,Hidden}` 抄 Codex 的 `ToolExposure`（只保留本项目用得上的三档）；
//! - `ToolApprovalSpec` 抄 ZCode 的 `ToolPermissionSpec` 三字段（`needsApproval` / `alwaysAsk` / `askOptions.allowAlways`）；
//! - `stop_turn_on_success` 抄 ZCode 的 `ToolMetadata.stopTurnOnSuccess`；
//! - `search_hint` 抄 ZCode 的 `ToolMetadata.searchHint`（只用于检索，不进模型请求）。
//!
//! 不引入 trait object：只有内置 provider 与外部 MCP 两种来源，枚举的穷尽性检查
//! 能在新增 provider 时强制补全分派。

use serde::{Deserialize, Serialize};

use crate::tools::naming;

/// 进程内内置 provider。每个变体对应 `tools/builtin/<name>.rs` 一个模块。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum BuiltinProvider {
    Memory,
    Schedule,
    Ui,
    Echo,
    ToolSearch,
}

impl BuiltinProvider {
    /// `transport_json` 里的 `provider` 取值；与迁移预置条目一致。
    pub fn provider_str(self) -> &'static str {
        match self {
            BuiltinProvider::Memory => "memory",
            BuiltinProvider::Schedule => "schedule",
            BuiltinProvider::Ui => "ui",
            BuiltinProvider::Echo => "echo",
            BuiltinProvider::ToolSearch => "tool_search",
        }
    }

    /// 固定服务器 id；内置工具名以它为前缀（`builtin-memory__search_memory`）。
    pub fn server_id(self) -> &'static str {
        match self {
            BuiltinProvider::Memory => "builtin-memory",
            BuiltinProvider::Schedule => "builtin-schedule",
            BuiltinProvider::Ui => "builtin-ui",
            BuiltinProvider::Echo => "builtin-echo",
            BuiltinProvider::ToolSearch => "builtin-tool-search",
        }
    }

    pub fn from_provider(provider: &str) -> Option<Self> {
        match provider {
            "memory" => Some(BuiltinProvider::Memory),
            "schedule" => Some(BuiltinProvider::Schedule),
            "ui" => Some(BuiltinProvider::Ui),
            "echo" => Some(BuiltinProvider::Echo),
            "tool_search" => Some(BuiltinProvider::ToolSearch),
            _ => None,
        }
    }

    /// 全部内置 provider；注册表与提示词装配按此顺序遍历，保证行为稳定。
    pub const ALL: &'static [BuiltinProvider] = &[
        BuiltinProvider::Memory,
        BuiltinProvider::Schedule,
        BuiltinProvider::Ui,
        BuiltinProvider::Echo,
        BuiltinProvider::ToolSearch,
    ];

    /// 是否需要持久化的启用开关（登记在 `mcp_servers` 表里）。
    ///
    /// `ui` 与 `tool_search` 是产品形态本身，用户不该关掉；它们的暴露条件由
    /// `exposure` 与提示词段落门控决定，不走数据库开关。
    pub fn is_toggleable(self) -> bool {
        matches!(
            self,
            BuiltinProvider::Memory | BuiltinProvider::Schedule | BuiltinProvider::Echo
        )
    }
}

/// 工具来源：内置 provider 或外部 MCP 服务器。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ToolOrigin {
    Builtin(BuiltinProvider),
    Mcp,
}

/// 本轮是否把工具声明给模型。抄 Codex `ToolExposure` 的三档子集。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ToolExposure {
    /// 直接进入本轮 tools 段。
    Direct,
    /// 只登记为「可按需加载」：模型看到名字，拿不到 schema，需先 `tool_search`。
    Deferred,
    /// 注册但不暴露给模型（例如服务器预算耗尽或工具被策略隐藏）。
    Hidden,
}

impl ToolExposure {
    pub fn is_direct(self) -> bool {
        matches!(self, ToolExposure::Direct)
    }

    pub fn is_deferred(self) -> bool {
        matches!(self, ToolExposure::Deferred)
    }
}

/// 「始终允许」是否可被记住。抄 ZCode `askOptions.allowAlways`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AllowAlways {
    /// 可以落长期规则（`tool_approval_rules` 一行）。
    Persistent,
    /// 只在本进程内记住（当前未使用，保留给「每次参数都不同」的工具）。
    Session,
    /// 不提供「始终允许」，每次都必须确认。
    Never,
}

/// 审批声明：工具只描述，不判定。抄 ZCode `ToolPermissionSpec`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolApprovalSpec {
    /// 是否需要用户确认。`false` 表示恒放行（如 UI 工具、工具检索）。
    pub needs_approval: bool,
    /// 无视一切放行规则，强制逐次确认。优先于 `needs_approval` 与长期 allow 规则。
    pub always_ask: bool,
    /// 「始终允许」的可记忆范围。
    pub allow_always: AllowAlways,
}

impl ToolApprovalSpec {
    /// 恒放行：内置于本进程、无外部副作用（UI 工具、tool_search）。
    pub const SKIP: ToolApprovalSpec = ToolApprovalSpec {
        needs_approval: false,
        always_ask: false,
        allow_always: AllowAlways::Never,
    };

    /// 默认审批：无长期规则时询问，可记住「始终允许」。
    pub const ASK: ToolApprovalSpec = ToolApprovalSpec {
        needs_approval: true,
        always_ask: false,
        allow_always: AllowAlways::Persistent,
    };

    /// 强制逐次审批：`delete_memory` / `delete_schedule`。
    pub const ALWAYS_ASK: ToolApprovalSpec = ToolApprovalSpec {
        needs_approval: true,
        always_ask: true,
        allow_always: AllowAlways::Never,
    };
}

/// 一个可供模型调用的工具。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDefinition {
    /// 服务器 id；内置工具为固定的内置服务器 id。
    pub server_id: String,
    /// 服务器上报的原始工具名，用于回查实际执行入口。
    pub tool_name: String,
    /// 发给模型的规范化工具名，保证全局唯一；也是本轮 tools 段的稳定排序键。
    pub model_name: String,
    pub description: String,
    /// JSON Schema 形式的参数定义。
    pub parameters: serde_json::Value,
    pub origin: ToolOrigin,
    pub exposure: ToolExposure,
    pub approval: ToolApprovalSpec,
    /// 成功即收尾本轮：内置记忆/日程的写类工具在正文非空时执行完直接结束。
    /// 抄 ZCode `stopTurnOnSuccess`；失败时**不**收尾（见 `agent_loop` 的轮次判定）。
    pub stop_turn_on_success: bool,
    /// 检索用提示，不进模型请求。抄 ZCode `searchHint`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search_hint: Option<String>,
}

impl ToolDefinition {
    /// 用命名规则补出 `model_name`；分派与排序之后统一由注册表消解冲突。
    pub fn new(
        server_id: impl Into<String>,
        tool_name: impl Into<String>,
        description: impl Into<String>,
        parameters: serde_json::Value,
        origin: ToolOrigin,
    ) -> Self {
        let server_id = server_id.into();
        let tool_name = tool_name.into();
        let model_name = naming::build_model_name(&server_id, &tool_name);
        Self {
            server_id,
            tool_name,
            model_name,
            description: description.into(),
            parameters,
            origin,
            exposure: ToolExposure::Direct,
            approval: ToolApprovalSpec::ASK,
            stop_turn_on_success: false,
            search_hint: None,
        }
    }

    pub fn with_exposure(mut self, exposure: ToolExposure) -> Self {
        self.exposure = exposure;
        self
    }

    pub fn with_approval(mut self, approval: ToolApprovalSpec) -> Self {
        self.approval = approval;
        self
    }

    pub fn with_stop_turn_on_success(mut self, stop: bool) -> Self {
        self.stop_turn_on_success = stop;
        self
    }

    pub fn with_search_hint(mut self, hint: impl Into<String>) -> Self {
        self.search_hint = Some(hint.into());
        self
    }

    pub fn is_builtin(&self) -> bool {
        matches!(self.origin, ToolOrigin::Builtin(_))
    }
}

/// 一次工具调用的入参（由模型返回的工具调用派生）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallRequest {
    /// 工具调用 id，与协议层的 tool_call_id 一致。
    pub id: String,
    pub server_id: String,
    /// 原始工具名。
    pub tool_name: String,
    /// 模型看到的规范化工具名，用于反查与审批规则。
    pub model_name: String,
    pub arguments_json: String,
}

/// 一次工具调用的执行结果，错误也以结果形式回填给模型。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallResult {
    pub ok: bool,
    pub content: String,
    pub is_error: bool,
    /// 部分内置工具（`show_cards` / `send_message_to_user`）在回填模型文本之外还会产出
    /// 一个待追加到助手消息里的消息块。不是工具的东西一律为 `None`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block: Option<crate::store::models::MessageBlock>,
}

impl ToolCallResult {
    pub fn success(content: String) -> Self {
        Self {
            ok: true,
            content,
            is_error: false,
            block: None,
        }
    }

    pub fn success_with_block(content: String, block: crate::store::models::MessageBlock) -> Self {
        Self {
            ok: true,
            content,
            is_error: false,
            block: Some(block),
        }
    }

    pub fn failure(message: String) -> Self {
        Self {
            ok: false,
            content: message,
            is_error: true,
            block: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_provider_ids_match_migrations() {
        // 这些字符串与 0003/0009/0012 的预置行、以及既有的 tool_approval_rules 键一一对应，
        // 改名会同时破坏历史 protocol_messages 与用户已保存的审批规则。
        assert_eq!(BuiltinProvider::Memory.server_id(), "builtin-memory");
        assert_eq!(BuiltinProvider::Schedule.server_id(), "builtin-schedule");
        assert_eq!(BuiltinProvider::Ui.server_id(), "builtin-ui");
        assert_eq!(BuiltinProvider::Echo.server_id(), "builtin-echo");
        assert_eq!(BuiltinProvider::Memory.provider_str(), "memory");
        assert_eq!(
            BuiltinProvider::from_provider("memory"),
            Some(BuiltinProvider::Memory)
        );
        assert_eq!(BuiltinProvider::from_provider("nope"), None);
    }

    #[test]
    fn only_persisted_providers_are_toggleable() {
        assert!(BuiltinProvider::Memory.is_toggleable());
        assert!(BuiltinProvider::Schedule.is_toggleable());
        assert!(BuiltinProvider::Echo.is_toggleable());
        assert!(!BuiltinProvider::Ui.is_toggleable());
        assert!(!BuiltinProvider::ToolSearch.is_toggleable());
    }

    #[test]
    fn new_definition_uses_naming_rule() {
        let definition = ToolDefinition::new(
            "builtin-echo",
            "echo",
            "回显",
            serde_json::json!({"type": "object"}),
            ToolOrigin::Builtin(BuiltinProvider::Echo),
        );
        assert_eq!(definition.model_name, "builtin-echo__echo");
        assert_eq!(definition.exposure, ToolExposure::Direct);
        assert_eq!(definition.approval, ToolApprovalSpec::ASK);
        assert!(!definition.stop_turn_on_success);
        assert!(definition.is_builtin());
    }

    #[test]
    fn approval_presets_match_the_three_known_policies() {
        // 用变量持有常量，避免 clippy 把断言当成恒真表达式优化掉。
        let skip = ToolApprovalSpec::SKIP;
        let ask = ToolApprovalSpec::ASK;
        let always_ask = ToolApprovalSpec::ALWAYS_ASK;

        assert!(!skip.needs_approval);
        assert!(!skip.always_ask);

        assert!(ask.needs_approval);
        assert!(!ask.always_ask);
        assert_eq!(ask.allow_always, AllowAlways::Persistent);

        assert!(always_ask.always_ask);
        assert_eq!(always_ask.allow_always, AllowAlways::Never);
    }

    #[test]
    fn tool_call_result_marks_failure_as_error() {
        let success = ToolCallResult::success("ok".into());
        assert!(success.ok);
        assert!(!success.is_error);
        assert!(success.block.is_none());

        let failure = ToolCallResult::failure("boom".into());
        assert!(!failure.ok);
        assert!(failure.is_error);
        assert_eq!(failure.content, "boom");
    }
}
