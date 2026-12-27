//! 生成任务注册表：以 `request_id` 映射取消令牌。
//!
//! 停止策略是"取消令牌置位后不再读取后续 chunk"，而不是 abort 掉整个任务，
//! 这样已生成内容仍能一次性落库。令牌同时覆盖模型流、审批等待与工具执行。

use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::store::models::ActiveGeneration;

pub struct GenerationRegistry {
    tasks: Mutex<HashMap<String, GenerationTask>>,
}

struct GenerationTask {
    cancel: CancellationToken,
    conversation_id: String,
    steer_after_step: AtomicBool,
}

impl Default for GenerationRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl GenerationRegistry {
    pub fn new() -> Self {
        Self {
            tasks: Mutex::new(HashMap::new()),
        }
    }

    pub fn register(
        &self,
        request_id: &str,
        conversation_id: &str,
    ) -> AppResult<CancellationToken> {
        let mut tasks = self
            .tasks
            .lock()
            .map_err(|_| AppError::Internal("生成任务注册表锁已中毒".into()))?;
        if tasks.contains_key(request_id) {
            return Err(AppError::InvalidInput(format!(
                "请求 {request_id} 已存在进行中的生成"
            )));
        }
        // 同一会话只允许一个生成任务：校验与注册在同一把锁内完成。
        if tasks
            .values()
            .any(|task| task.conversation_id == conversation_id)
        {
            return Err(AppError::GenerationInProgress);
        }
        let cancel = CancellationToken::new();
        tasks.insert(
            request_id.to_string(),
            GenerationTask {
                cancel: cancel.clone(),
                conversation_id: conversation_id.to_string(),
                steer_after_step: AtomicBool::new(false),
            },
        );
        Ok(cancel)
    }

    pub fn request_stop(&self, request_id: &str) -> bool {
        match self.tasks.lock() {
            Ok(tasks) => match tasks.get(request_id) {
                Some(task) => {
                    task.cancel.cancel();
                    true
                }
                None => false,
            },
            Err(_) => false,
        }
    }

    /// 请求在当前 step 完成（全部工具结果补齐）后让位给后续用户消息。
    /// 与 `request_stop` 的区别是不碰取消令牌，也不取消待审批项。
    pub fn request_steer(&self, request_id: &str) -> bool {
        match self.tasks.lock() {
            Ok(tasks) => match tasks.get(request_id) {
                Some(task) => {
                    task.steer_after_step.store(true, Ordering::Release);
                    true
                }
                None => false,
            },
            Err(_) => false,
        }
    }

    pub fn is_steer_requested(&self, request_id: &str) -> bool {
        self.tasks
            .lock()
            .ok()
            .and_then(|tasks| {
                tasks
                    .get(request_id)
                    .map(|task| task.steer_after_step.load(Ordering::Acquire))
            })
            .unwrap_or(false)
    }

    pub fn remove(&self, request_id: &str) {
        if let Ok(mut tasks) = self.tasks.lock() {
            tasks.remove(request_id);
        }
    }

    pub fn is_running(&self, request_id: &str) -> bool {
        self.tasks
            .lock()
            .map(|tasks| tasks.contains_key(request_id))
            .unwrap_or(false)
    }

    /// 该会话是否仍有进行中的生成，用于判断流式节点是否已失去归属。
    pub fn is_conversation_running(&self, conversation_id: &str) -> bool {
        self.find_request_id_for_conversation(conversation_id)
            .is_some()
    }

    /// 该会话当前生成任务的 request id；刷新页面后前端据此恢复停止按钮。
    pub fn find_request_id_for_conversation(&self, conversation_id: &str) -> Option<String> {
        self.tasks
            .lock()
            .ok()?
            .iter()
            .find(|(_, task)| task.conversation_id == conversation_id)
            .map(|(request_id, _)| request_id.clone())
    }

    /// 当前全部在跑的生成任务；前端刷新时一次性恢复所有会话的脉冲。
    pub fn list_active_generations(&self) -> Vec<ActiveGeneration> {
        let Ok(tasks) = self.tasks.lock() else {
            return Vec::new();
        };
        tasks
            .iter()
            .map(|(request_id, task)| ActiveGeneration {
                conversation_id: task.conversation_id.clone(),
                request_id: request_id.clone(),
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn register_and_stop_generation_task() {
        let registry = GenerationRegistry::new();
        let cancel = registry.register("req-1", "conv-1").expect("注册失败");
        assert!(registry.is_running("req-1"));
        assert!(registry.is_conversation_running("conv-1"));
        assert_eq!(
            registry.find_request_id_for_conversation("conv-1").as_deref(),
            Some("req-1")
        );
        assert_eq!(
            registry.list_active_generations(),
            vec![ActiveGeneration {
                conversation_id: "conv-1".into(),
                request_id: "req-1".into(),
            }]
        );
        assert!(!registry.is_conversation_running("conv-2"));
        assert!(!cancel.is_cancelled());
        assert!(registry.request_stop("req-1"));
        assert!(cancel.is_cancelled());
        assert!(!registry.request_stop("missing"));
        registry.remove("req-1");
        assert!(!registry.is_running("req-1"));
        assert!(!registry.is_conversation_running("conv-1"));
        assert!(registry.list_active_generations().is_empty());
        assert!(registry.register("req-1", "conv-1").is_ok());
    }

    #[test]
    fn steer_flag_does_not_cancel_token_or_other_tasks() {
        let registry = GenerationRegistry::new();
        let cancel_a = registry.register("req-a", "conv-a").expect("注册失败");
        let cancel_b = registry.register("req-b", "conv-b").expect("注册失败");

        assert!(!registry.is_steer_requested("req-a"));
        assert!(!registry.request_steer("missing"));
        assert!(registry.request_steer("req-a"));
        assert!(registry.is_steer_requested("req-a"));
        assert!(!registry.is_steer_requested("req-b"));
        assert!(!cancel_a.is_cancelled());
        assert!(!cancel_b.is_cancelled());
        assert!(registry.request_steer("req-b"));
        assert!(registry.is_steer_requested("req-b"));

        registry.remove("req-a");
        assert!(!registry.is_steer_requested("req-a"));
        assert!(registry.is_steer_requested("req-b"));
    }

    #[test]
    fn rejects_second_task_for_same_conversation() {
        let registry = GenerationRegistry::new();
        registry.register("req-1", "conv-1").expect("首次注册失败");
        let rejected = registry.register("req-2", "conv-1");
        assert!(matches!(rejected, Err(AppError::GenerationInProgress)));
        assert!(registry.register("req-2", "conv-2").is_ok());
    }

    #[test]
    fn allows_parallel_tasks_for_different_conversations() {
        let registry = GenerationRegistry::new();
        registry.register("req-a", "conv-a").expect("会话 A 注册失败");
        registry.register("req-b", "conv-b").expect("会话 B 注册失败");
        assert!(registry.is_running("req-a"));
        assert!(registry.is_running("req-b"));
        assert_eq!(
            registry.find_request_id_for_conversation("conv-b").as_deref(),
            Some("req-b")
        );
        let mut active = registry.list_active_generations();
        active.sort_by(|left, right| left.conversation_id.cmp(&right.conversation_id));
        assert_eq!(
            active,
            vec![
                ActiveGeneration {
                    conversation_id: "conv-a".into(),
                    request_id: "req-a".into(),
                },
                ActiveGeneration {
                    conversation_id: "conv-b".into(),
                    request_id: "req-b".into(),
                },
            ]
        );
        // 结束一路不应影响另一路。
        registry.remove("req-a");
        assert!(!registry.is_running("req-a"));
        assert!(registry.is_running("req-b"));
        assert_eq!(
            registry.list_active_generations(),
            vec![ActiveGeneration {
                conversation_id: "conv-b".into(),
                request_id: "req-b".into(),
            }]
        );
    }
}
