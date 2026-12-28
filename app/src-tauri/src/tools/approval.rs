//! 审批决策：把工具声明里的 `ToolApprovalSpec` 翻译成一次具体决策。
//!
//! 工具只声明（抄 ZCode `ToolPermissionSpec`），判定在这里：
//! - `always_ask` → 忽略一切长期规则，必问，且不提供「始终允许」；
//! - `needs_approval == false` → 恒放行；
//! - 否则查长期规则：`allow` → 本次放行，`deny` → 拒绝，无规则 → 询问。
//!
//! 读库失败按「需要询问」处理：宁可多问一次也不误放行。

use crate::AppState;
use crate::agent::approval_registry::ToolApprovalDecision;
use crate::store::tool_approval_store;
use crate::tools::definition::{AllowAlways, ToolApprovalSpec};

/// 一次调用的审批结论。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalOutcome {
    /// 直接执行，不弹窗。
    Skip,
    /// 直接拒绝（长期 deny 规则）。
    Deny,
    /// 等待用户决策。
    Ask,
}

/// 长期规则里保存的策略值。
const POLICY_ALLOW: &str = "allow";
const POLICY_DENY: &str = "deny";

/// 决定一次调用是否需要询问用户。
pub fn decide(state: &AppState, model_name: &str, spec: ToolApprovalSpec) -> ApprovalOutcome {
    if !spec.needs_approval {
        return ApprovalOutcome::Skip;
    }
    if spec.always_ask {
        // 强制逐次审批：不读长期规则，也不允许「始终允许」。
        return ApprovalOutcome::Ask;
    }
    match read_policy(state, model_name).as_deref() {
        Some(POLICY_ALLOW) => ApprovalOutcome::Skip,
        Some(POLICY_DENY) => ApprovalOutcome::Deny,
        _ => ApprovalOutcome::Ask,
    }
}

/// 用户点「始终允许」时是否可以落长期规则。
pub fn can_persist_allow(spec: ToolApprovalSpec) -> bool {
    matches!(spec.allow_always, AllowAlways::Persistent) && !spec.always_ask
}

/// 把用户决策收敛成允许/拒绝。
///
/// `always_ask` 的工具上「始终允许」按「本次允许」执行（抄改造前的
/// `coerce_approval_decision`），以保证「删除类工具永远逐次确认」。
pub fn coerce_decision(spec: ToolApprovalSpec, decision: ToolApprovalDecision) -> ToolApprovalDecision {
    if spec.always_ask && decision == ToolApprovalDecision::AlwaysAllow {
        ToolApprovalDecision::AllowOnce
    } else {
        decision
    }
}

fn read_policy(state: &AppState, model_name: &str) -> Option<String> {
    match state
        .db
        .with_conn(|conn| tool_approval_store::find_tool_approval_policy(conn, model_name))
    {
        Ok(policy) => policy,
        Err(err) => {
            tracing::warn!(error = %err, "读取工具审批规则失败，按需要审批处理");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppResult;
    use crate::llm::secret_store::SecretStore;
    use crate::session::generation_registry::GenerationRegistry;
    use crate::session::temp_session_store::TempSessionStore;
    use crate::store::db::Database;
    use crate::store::migration;
    use crate::tools::definition::ToolApprovalSpec;

    fn test_state() -> AppState {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| -> AppResult<()> {
                migration::run_migrations(conn)?;
                Ok(())
            })
            .expect("迁移失败");
        let plugins = crate::plugin::PluginHost::new(&database).expect("插件宿主初始化失败");
        AppState {
            db: database,
            temp_sessions: TempSessionStore::new(),
            generation: GenerationRegistry::new(),
            secrets: SecretStore::new(&std::env::temp_dir()),
            approvals: crate::agent::approval_registry::ApprovalRegistry::new(),
            mcp: crate::mcp::McpManager::new(),
            scripts: crate::script::ScriptManager::new(std::env::temp_dir()),
            plugins,
            compaction_cache: crate::llm::compaction::CompactionCache::new(),
            memory: crate::memory::MemoryService::new(std::env::temp_dir()),
            data_dir: std::path::PathBuf::from("."),
        }
    }

    fn set_policy(state: &AppState, model_name: &str, policy: &str) {
        state
            .db
            .with_conn(|conn| {
                tool_approval_store::upsert_tool_approval_policy(conn, model_name, policy)
            })
            .expect("写规则失败");
    }

    const NAME: &str = "builtin-echo__echo";

    #[test]
    fn skip_spec_never_asks() {
        let state = test_state();
        assert_eq!(
            decide(&state, NAME, ToolApprovalSpec::SKIP),
            ApprovalOutcome::Skip
        );
    }

    #[test]
    fn ask_spec_without_rule_asks() {
        let state = test_state();
        assert_eq!(
            decide(&state, NAME, ToolApprovalSpec::ASK),
            ApprovalOutcome::Ask
        );
    }

    #[test]
    fn ask_spec_honors_persisted_allow_and_deny() {
        let state = test_state();
        set_policy(&state, NAME, "allow");
        assert_eq!(
            decide(&state, NAME, ToolApprovalSpec::ASK),
            ApprovalOutcome::Skip
        );
        set_policy(&state, NAME, "deny");
        assert_eq!(
            decide(&state, NAME, ToolApprovalSpec::ASK),
            ApprovalOutcome::Deny
        );
    }

    #[test]
    fn always_ask_ignores_persisted_allow() {
        let state = test_state();
        set_policy(&state, NAME, "allow");
        assert_eq!(
            decide(&state, NAME, ToolApprovalSpec::ALWAYS_ASK),
            ApprovalOutcome::Ask,
            "强制逐次审批的工具不得被长期规则放行"
        );
    }

    #[test]
    fn always_ask_downgrades_always_allow_to_once() {
        assert_eq!(
            coerce_decision(
                ToolApprovalSpec::ALWAYS_ASK,
                ToolApprovalDecision::AlwaysAllow
            ),
            ToolApprovalDecision::AllowOnce
        );
        assert_eq!(
            coerce_decision(ToolApprovalSpec::ASK, ToolApprovalDecision::AlwaysAllow),
            ToolApprovalDecision::AlwaysAllow
        );
    }

    #[test]
    fn only_persistent_and_non_forced_specs_can_persist() {
        assert!(can_persist_allow(ToolApprovalSpec::ASK));
        assert!(!can_persist_allow(ToolApprovalSpec::ALWAYS_ASK));
        assert!(!can_persist_allow(ToolApprovalSpec::SKIP));
    }
}
