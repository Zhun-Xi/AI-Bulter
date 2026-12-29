//! 工具审批状态机：登记等待者 → 用户决策 / 超时 / 取消 → 唤醒或拒绝。
//!
//! 只借用 Codex 的状态流转，不包含 Guardian、沙箱或自动审批。
//! 每个待审批项以 `(request_id, tool_call_id)` 为键，跨会话互不干扰。

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::store::models::ToolApprovalRequest;

/// 已解决键的保留上限：仅用于把「重复决策」与「从未存在」区分开。
const RESOLVED_KEY_LIMIT: usize = 512;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolApprovalDecision {
    AllowOnce,
    AlwaysAllow,
    Deny,
}

struct PendingApproval {
    request: ToolApprovalRequest,
    model_name: String,
    /// 该工具的审批声明；命令层据此判断能否落长期「始终允许」规则。
    approval_spec: crate::tools::ToolApprovalSpec,
    decision_sender: oneshot::Sender<ToolApprovalDecision>,
}

#[derive(Default)]
struct ApprovalRegistryInner {
    pending: HashMap<(String, String), PendingApproval>,
    resolved_keys: HashSet<(String, String)>,
}

#[derive(Default)]
pub struct ApprovalRegistry {
    inner: Mutex<ApprovalRegistryInner>,
}

impl ApprovalRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// 登记后等待决策。超时或取消时清理登记并返回 `Deny`。
    pub async fn wait_for_decision(
        &self,
        request: ToolApprovalRequest,
        model_name: String,
        approval_spec: crate::tools::ToolApprovalSpec,
        timeout: Duration,
        cancel: CancellationToken,
    ) -> ToolApprovalDecision {
        let key = (request.request_id.clone(), request.tool_call_id.clone());
        let (decision_sender, decision_receiver) = oneshot::channel();
        self.lock_inner().pending.insert(
            key.clone(),
            PendingApproval {
                request,
                model_name,
                approval_spec,
                decision_sender,
            },
        );

        let decision = tokio::select! {
            received = decision_receiver => received.unwrap_or(ToolApprovalDecision::Deny),
            _ = tokio::time::sleep(timeout) => ToolApprovalDecision::Deny,
            _ = cancel.cancelled() => ToolApprovalDecision::Deny,
        };

        // 正常决策时 `resolve` 已移除登记，这里是超时/取消路径的清理与兜底。
        self.lock_inner().pending.remove(&key);
        decision
    }

    /// 提交用户决策。不存在返回 `NotFound`，重复决策返回 `InvalidInput`。
    pub fn resolve(
        &self,
        request_id: &str,
        tool_call_id: &str,
        decision: ToolApprovalDecision,
    ) -> AppResult<()> {
        let key = (request_id.to_string(), tool_call_id.to_string());
        let mut inner = self.lock_inner();
        let Some(pending) = inner.pending.remove(&key) else {
            return if inner.resolved_keys.contains(&key) {
                Err(AppError::InvalidInput(format!(
                    "审批请求 {request_id}/{tool_call_id} 已处理，不能重复决策"
                )))
            } else {
                Err(AppError::NotFound(format!(
                    "审批请求 {request_id}/{tool_call_id} 不存在"
                )))
            };
        };
        inner.remember_resolved(key);
        // 等待者可能已因超时或取消退出，此时决策不再送达。
        let _ = pending.decision_sender.send(decision);
        Ok(())
    }

    /// 供命令在写「始终允许」规则时取得模型名。
    pub fn find_model_name(&self, request_id: &str, tool_call_id: &str) -> Option<String> {
        self.lock_inner()
            .pending
            .get(&(request_id.to_string(), tool_call_id.to_string()))
            .map(|pending| pending.model_name.clone())
    }

    /// 待审批工具的审批声明；命令层据此决定能否落长期规则。
    ///
    /// 窗口期与 `find_model_name` 相同：用户只在卡片可见时提交决策，
    /// 此时登记一定还在。
    pub fn find_approval_spec(
        &self,
        request_id: &str,
        tool_call_id: &str,
    ) -> Option<crate::tools::ToolApprovalSpec> {
        self.lock_inner()
            .pending
            .get(&(request_id.to_string(), tool_call_id.to_string()))
            .map(|pending| pending.approval_spec)
    }

    /// 供会话快照恢复待审批卡片。
    pub fn find_pending_for_conversation(
        &self,
        conversation_id: &str,
    ) -> Option<ToolApprovalRequest> {
        self.lock_inner()
            .pending
            .values()
            .find(|pending| pending.request.conversation_id == conversation_id)
            .map(|pending| pending.request.clone())
    }

    /// 停止生成等场景：把该请求的所有待审批以 `Deny` 唤醒并清理。
    pub fn cancel_request(&self, request_id: &str) {
        let mut inner = self.lock_inner();
        let keys: Vec<(String, String)> = inner
            .pending
            .keys()
            .filter(|(key_request_id, _)| key_request_id == request_id)
            .cloned()
            .collect();
        for key in keys {
            if let Some(pending) = inner.pending.remove(&key) {
                let _ = pending.decision_sender.send(ToolApprovalDecision::Deny);
            }
        }
    }

    fn lock_inner(&self) -> MutexGuard<'_, ApprovalRegistryInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl ApprovalRegistryInner {
    fn remember_resolved(&mut self, key: (String, String)) {
        if self.resolved_keys.len() >= RESOLVED_KEY_LIMIT {
            self.resolved_keys.clear();
        }
        self.resolved_keys.insert(key);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;

    fn sample_request(request_id: &str, tool_call_id: &str) -> ToolApprovalRequest {
        ToolApprovalRequest {
            request_id: request_id.to_string(),
            tool_call_id: tool_call_id.to_string(),
            conversation_id: "conv-1".to_string(),
            server_id: "builtin-echo".to_string(),
            tool_name: "echo".to_string(),
            arguments_json: "{\"text\":\"hi\"}".to_string(),
            summary: None,
            can_allow_always: true,
        }
    }

    async fn wait_until_registered(
        registry: &ApprovalRegistry,
        request_id: &str,
        tool_call_id: &str,
    ) {
        for _ in 0..100 {
            if registry.find_model_name(request_id, tool_call_id).is_some() {
                return;
            }
            tokio::task::yield_now().await;
        }
        panic!("审批登记未出现");
    }

    fn spawn_wait(
        registry: &Arc<ApprovalRegistry>,
        request: ToolApprovalRequest,
        timeout: Duration,
        cancel: CancellationToken,
    ) -> tokio::task::JoinHandle<ToolApprovalDecision> {
        let registry = Arc::clone(registry);
        tokio::spawn(async move {
            registry
                .wait_for_decision(request, "model-a".to_string(), crate::tools::ToolApprovalSpec::ASK, timeout, cancel)
                .await
        })
    }

    #[test]
    fn decisions_serialize_as_snake_case() {
        let cases = [
            (ToolApprovalDecision::AllowOnce, "allow_once"),
            (ToolApprovalDecision::AlwaysAllow, "always_allow"),
            (ToolApprovalDecision::Deny, "deny"),
        ];
        for (decision, expected) in cases {
            assert_eq!(serde_json::to_value(decision).unwrap(), expected);
        }
    }

    #[tokio::test]
    async fn decisions_are_delivered_to_waiter() {
        for decision in [
            ToolApprovalDecision::AllowOnce,
            ToolApprovalDecision::AlwaysAllow,
            ToolApprovalDecision::Deny,
        ] {
            let registry = Arc::new(ApprovalRegistry::new());
            let request = sample_request("req-1", "call-1");
            let task = spawn_wait(
                &registry,
                request,
                Duration::from_secs(30),
                CancellationToken::new(),
            );
            wait_until_registered(&registry, "req-1", "call-1").await;
            assert_eq!(
                registry.find_model_name("req-1", "call-1").as_deref(),
                Some("model-a")
            );

            registry
                .resolve("req-1", "call-1", decision)
                .expect("决策应被接受");
            assert_eq!(task.await.expect("等待任务失败"), decision);
            assert!(registry.find_model_name("req-1", "call-1").is_none());
        }
    }

    #[test]
    fn unknown_request_reports_not_found() {
        let registry = ApprovalRegistry::new();
        let result = registry.resolve("missing", "call-1", ToolApprovalDecision::AllowOnce);
        assert!(matches!(result, Err(AppError::NotFound(_))));
    }

    #[tokio::test]
    async fn duplicate_decision_reports_invalid_input() {
        let registry = Arc::new(ApprovalRegistry::new());
        let task = spawn_wait(
            &registry,
            sample_request("req-1", "call-1"),
            Duration::from_secs(30),
            CancellationToken::new(),
        );
        wait_until_registered(&registry, "req-1", "call-1").await;

        registry
            .resolve("req-1", "call-1", ToolApprovalDecision::AllowOnce)
            .expect("首次决策应被接受");
        let duplicate = registry.resolve("req-1", "call-1", ToolApprovalDecision::Deny);
        assert!(matches!(duplicate, Err(AppError::InvalidInput(_))));

        assert_eq!(
            task.await.expect("等待任务失败"),
            ToolApprovalDecision::AllowOnce
        );
    }

    #[tokio::test]
    async fn timeout_returns_deny_and_clears_registration() {
        let registry = ApprovalRegistry::new();
        let decision = registry
            .wait_for_decision(
                sample_request("req-1", "call-1"),
                "model-a".to_string(),
                crate::tools::ToolApprovalSpec::ASK,
                Duration::from_millis(10),
                CancellationToken::new(),
            )
            .await;
        assert_eq!(decision, ToolApprovalDecision::Deny);
        assert!(registry.find_model_name("req-1", "call-1").is_none());
        assert!(registry.find_pending_for_conversation("conv-1").is_none());
        assert!(matches!(
            registry.resolve("req-1", "call-1", ToolApprovalDecision::Deny),
            Err(AppError::NotFound(_))
        ));
    }

    #[tokio::test]
    async fn cancellation_returns_deny_and_clears_registration() {
        let registry = Arc::new(ApprovalRegistry::new());
        let cancel = CancellationToken::new();
        let task = spawn_wait(
            &registry,
            sample_request("req-1", "call-1"),
            Duration::from_secs(30),
            cancel.clone(),
        );
        wait_until_registered(&registry, "req-1", "call-1").await;

        cancel.cancel();
        assert_eq!(
            task.await.expect("等待任务失败"),
            ToolApprovalDecision::Deny
        );
        assert!(registry.find_model_name("req-1", "call-1").is_none());
        assert!(matches!(
            registry.resolve("req-1", "call-1", ToolApprovalDecision::AllowOnce),
            Err(AppError::NotFound(_))
        ));
    }

    #[tokio::test]
    async fn pending_request_is_found_by_conversation() {
        let registry = Arc::new(ApprovalRegistry::new());
        let request = sample_request("req-1", "call-1");
        let task = spawn_wait(
            &registry,
            request.clone(),
            Duration::from_secs(30),
            CancellationToken::new(),
        );
        wait_until_registered(&registry, "req-1", "call-1").await;

        assert_eq!(
            registry.find_pending_for_conversation("conv-1"),
            Some(request)
        );
        assert!(
            registry
                .find_pending_for_conversation("conv-other")
                .is_none()
        );

        registry.cancel_request("req-1");
        assert_eq!(
            task.await.expect("等待任务失败"),
            ToolApprovalDecision::Deny
        );
        assert!(registry.find_pending_for_conversation("conv-1").is_none());
    }

    #[tokio::test]
    async fn cancel_request_denies_all_pending_and_blocks_resolve() {
        let registry = Arc::new(ApprovalRegistry::new());
        let first = spawn_wait(
            &registry,
            sample_request("req-1", "call-1"),
            Duration::from_secs(30),
            CancellationToken::new(),
        );
        let second = spawn_wait(
            &registry,
            sample_request("req-1", "call-2"),
            Duration::from_secs(30),
            CancellationToken::new(),
        );
        wait_until_registered(&registry, "req-1", "call-1").await;
        wait_until_registered(&registry, "req-1", "call-2").await;

        registry.cancel_request("req-1");
        assert_eq!(
            first.await.expect("等待任务失败"),
            ToolApprovalDecision::Deny
        );
        assert_eq!(
            second.await.expect("等待任务失败"),
            ToolApprovalDecision::Deny
        );
        assert!(matches!(
            registry.resolve("req-1", "call-1", ToolApprovalDecision::AllowOnce),
            Err(AppError::NotFound(_))
        ));
    }
}
