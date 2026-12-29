//! Tauri 命令层：按领域拆分，参数与返回值遵循 IPC 契约。

pub mod app;
pub mod conversation;
pub mod document;
pub mod history;
pub mod memory;
pub mod model_config;
pub mod plugin;
pub mod proactive;
pub mod schedule;
pub mod streaming;
pub mod update;

use crate::AppState;
use crate::error::AppResult;
use crate::session::repository::{ConversationRepo, SqliteConversationRepo, TempConversationRepo};
use crate::session::session_registry::SessionRegistry;

/// 按会话 id 路由到持久化仓储或临时会话仓储，命令层因此无需关心存放位置。
pub(crate) fn with_conversation_repo<T>(
    state: &AppState,
    conversation_id: &str,
    action: impl FnOnce(&dyn ConversationRepo) -> AppResult<T>,
) -> AppResult<T> {
    if SessionRegistry::is_temp_id(conversation_id) {
        let repo = TempConversationRepo::new(&state.temp_sessions);
        action(&repo)
    } else {
        let repo = SqliteConversationRepo::new(&state.db);
        action(&repo)
    }
}
