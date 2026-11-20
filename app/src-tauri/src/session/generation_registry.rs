//! 生成任务注册表：以 `request_id` 映射停止标记。
//!
//! 停止策略是"检查标记后不再读取后续 chunk"，而不是 abort 掉整个任务，
//! 这样已生成内容仍能一次性落库。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use crate::error::{AppError, AppResult};

pub struct GenerationRegistry {
    tasks: Mutex<HashMap<String, Arc<AtomicBool>>>,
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

    pub fn register(&self, request_id: &str) -> AppResult<Arc<AtomicBool>> {
        let mut tasks = self
            .tasks
            .lock()
            .map_err(|_| AppError::Internal("生成任务注册表锁已中毒".into()))?;
        if tasks.contains_key(request_id) {
            return Err(AppError::InvalidInput(format!(
                "请求 {request_id} 已存在进行中的生成"
            )));
        }
        let stop_flag = Arc::new(AtomicBool::new(false));
        tasks.insert(request_id.to_string(), stop_flag.clone());
        Ok(stop_flag)
    }

    pub fn request_stop(&self, request_id: &str) -> bool {
        match self.tasks.lock() {
            Ok(tasks) => match tasks.get(request_id) {
                Some(stop_flag) => {
                    stop_flag.store(true, Ordering::SeqCst);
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
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn register_and_stop_generation_task() {
        let registry = GenerationRegistry::new();
        let stop_flag = registry.register("req-1").expect("注册失败");
        assert!(registry.is_running("req-1"));
        assert!(!stop_flag.load(Ordering::SeqCst));
        assert!(registry.request_stop("req-1"));
        assert!(stop_flag.load(Ordering::SeqCst));
        assert!(!registry.request_stop("missing"));
        registry.remove("req-1");
        assert!(!registry.is_running("req-1"));
        assert!(registry.register("req-1").is_ok());
    }
}
