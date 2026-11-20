//! 生成任务注册表：以 `request_id` 映射取消令牌。
//!
//! 停止策略是"取消令牌置位后不再读取后续 chunk"，而不是 abort 掉整个任务，
//! 这样已生成内容仍能一次性落库。令牌同时覆盖模型流、审批等待与工具执行。

use std::collections::HashMap;
use std::sync::Mutex;

use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};

pub struct GenerationRegistry {
    tasks: Mutex<HashMap<String, GenerationTask>>,
}

struct GenerationTask {
    cancel: CancellationToken,
    conversation_id: String,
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
        self.tasks
            .lock()
            .map(|tasks| {
                tasks
                    .values()
                    .any(|task| task.conversation_id == conversation_id)
            })
            .unwrap_or(false)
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
        assert!(!registry.is_conversation_running("conv-2"));
        assert!(!cancel.is_cancelled());
        assert!(registry.request_stop("req-1"));
        assert!(cancel.is_cancelled());
        assert!(!registry.request_stop("missing"));
        registry.remove("req-1");
        assert!(!registry.is_running("req-1"));
        assert!(!registry.is_conversation_running("conv-1"));
        assert!(registry.register("req-1", "conv-1").is_ok());
    }

    #[test]
    fn rejects_second_task_for_same_conversation() {
        let registry = GenerationRegistry::new();
        registry.register("req-1", "conv-1").expect("首次注册失败");
        let rejected = registry.register("req-2", "conv-1");
        assert!(matches!(rejected, Err(AppError::GenerationInProgress)));
        assert!(registry.register("req-2", "conv-2").is_ok());
    }
}
