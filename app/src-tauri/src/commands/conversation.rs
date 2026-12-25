//! 会话管理命令。

use tauri::State;

use crate::AppState;
use crate::error::{AppError, AppResult};
use crate::session::conversation_tree;
use crate::session::conversion;
use crate::session::repository::{ConversationRepo, SqliteConversationRepo};
use crate::session::session_registry::SessionRegistry;
use crate::session::{DEFAULT_CONVERSATION_TITLE, TitleSource, derive_title_from_content};
use crate::store::conversation_store;
use crate::store::models::{
    ActiveGeneration, ConversationFolder, ConversationSnapshot, ConversationSummary, NodeStatus,
};

use super::with_conversation_repo;

#[tauri::command]
pub fn list_conversations(
    state: State<'_, AppState>,
    query: Option<String>,
) -> AppResult<Vec<ConversationSummary>> {
    let keyword = query
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let mut summaries = state
        .db
        .with_conn(|conn| conversation_store::list_conversation_summaries(conn, keyword))?;
    summaries.extend(state.temp_sessions.list_summaries(keyword)?);
    summaries.sort_by(|left, right| {
        right
            .is_pinned
            .cmp(&left.is_pinned)
            .then(right.last_message_at.cmp(&left.last_message_at))
            .then(right.updated_at.cmp(&left.updated_at))
    });
    Ok(summaries)
}

#[tauri::command]
pub fn list_active_generations(state: State<'_, AppState>) -> Vec<ActiveGeneration> {
    // 一次返回全部在跑的生成，前端刷新后据此恢复所有会话的脉冲，
    // 不必为每个会话单独查询。
    state.generation.list_active_generations()
}

#[tauri::command]
pub fn list_conversation_folders(state: State<'_, AppState>) -> AppResult<Vec<ConversationFolder>> {
    state
        .db
        .with_conn(|conn| conversation_store::list_conversation_folders(conn))
}

#[tauri::command]
pub fn create_conversation_folder(
    state: State<'_, AppState>,
    name: String,
) -> AppResult<ConversationFolder> {
    state
        .db
        .with_conn(|conn| conversation_store::create_conversation_folder(conn, &name))
}

#[tauri::command]
pub fn rename_conversation_folder(
    state: State<'_, AppState>,
    folder_id: String,
    name: String,
) -> AppResult<ConversationFolder> {
    state
        .db
        .with_conn(|conn| conversation_store::rename_conversation_folder(conn, &folder_id, &name))
}

#[tauri::command]
pub fn delete_conversation_folder(
    state: State<'_, AppState>,
    folder_id: String,
) -> AppResult<()> {
    state
        .db
        .with_conn(|conn| conversation_store::delete_conversation_folder(conn, &folder_id))
}

#[tauri::command]
pub fn move_conversation_to_folder(
    state: State<'_, AppState>,
    conversation_id: String,
    folder_id: Option<String>,
) -> AppResult<ConversationSummary> {
    if SessionRegistry::is_temp_id(&conversation_id) {
        return Err(AppError::InvalidInput("临时会话不能归类".into()));
    }
    let folder_id = folder_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    state.db.with_conn(|conn| {
        conversation_store::set_conversation_folder_in_db(conn, &conversation_id, folder_id)
    })
}

#[tauri::command]
pub fn rename_conversation(
    state: State<'_, AppState>,
    conversation_id: String,
    title: String,
) -> AppResult<ConversationSummary> {
    let title = title.trim().to_string();
    if title.is_empty() {
        return Err(AppError::InvalidInput("会话标题不能为空".into()));
    }
    if SessionRegistry::is_temp_id(&conversation_id) {
        return state.temp_sessions.rename_session(&conversation_id, &title);
    }
    state.db.with_conn(|conn| {
        conversation_store::rename_conversation_in_db(conn, &conversation_id, &title)?;
        conversation_store::find_conversation_summary(conn, &conversation_id)?
            .ok_or_else(|| AppError::NotFound(format!("会话 {conversation_id} 不存在")))
    })
}

#[tauri::command]
pub fn delete_conversation(state: State<'_, AppState>, conversation_id: String) -> AppResult<()> {
    with_conversation_repo(state.inner(), &conversation_id, |repo| {
        conversation_tree::ensure_conversation_not_streaming(repo, &conversation_id)
    })?;
    if SessionRegistry::is_temp_id(&conversation_id) {
        return state.temp_sessions.discard_session(&conversation_id);
    }
    state
        .db
        .with_conn(|conn| conversation_store::delete_conversation_in_db(conn, &conversation_id))
}

#[tauri::command]
pub fn set_conversation_pinned(
    state: State<'_, AppState>,
    conversation_id: String,
    pinned: bool,
) -> AppResult<ConversationSummary> {
    if SessionRegistry::is_temp_id(&conversation_id) {
        return state.temp_sessions.set_pinned(&conversation_id, pinned);
    }
    state.db.with_conn(|conn| {
        conversation_store::set_conversation_pinned_in_db(conn, &conversation_id, pinned)?;
        conversation_store::find_conversation_summary(conn, &conversation_id)?
            .ok_or_else(|| AppError::NotFound(format!("会话 {conversation_id} 不存在")))
    })
}

#[tauri::command]
pub fn toggle_conversation_pinned(
    state: State<'_, AppState>,
    conversation_id: String,
) -> AppResult<ConversationSummary> {
    if SessionRegistry::is_temp_id(&conversation_id) {
        return state.temp_sessions.toggle_pinned(&conversation_id);
    }
    state.db.with_conn(|conn| {
        conversation_store::toggle_conversation_pinned_in_db(conn, &conversation_id)
    })
}

#[tauri::command]
pub fn get_conversation(
    state: State<'_, AppState>,
    conversation_id: String,
) -> AppResult<ConversationSnapshot> {
    // 刷新后旧事件通道失效：若该会话已没有进行中的生成任务，
    // 残留的流式节点先标记为中断，避免界面永远停在“生成中”。
    if !state.generation.is_conversation_running(&conversation_id) {
        let _ = with_conversation_repo(state.inner(), &conversation_id, |repo| {
            conversation_tree::interrupt_streaming_nodes(repo, &conversation_id)
        });
    }
    let mut snapshot = with_conversation_repo(state.inner(), &conversation_id, |repo| {
        repo.load_snapshot(&conversation_id)
    })?;
    // 刷新页面后据此恢复审批卡片；后端是待审批状态的唯一真相源。
    snapshot.pending_approval = state
        .approvals
        .find_pending_for_conversation(&conversation_id);
    // 刷新后事件通道已断开，但后台可能仍在生成：回传 request id 让前端恢复停止入口。
    snapshot.active_request_id = state
        .generation
        .find_request_id_for_conversation(&conversation_id);
    Ok(snapshot)
}

#[tauri::command]
pub fn activate_node(
    state: State<'_, AppState>,
    conversation_id: String,
    node_id: String,
) -> AppResult<ConversationSnapshot> {
    let snapshot = with_conversation_repo(state.inner(), &conversation_id, |repo| {
        conversation_tree::ensure_conversation_not_streaming(repo, &conversation_id)?;
        let leaf = conversation_tree::latest_leaf_of_branch(repo, &conversation_id, &node_id)?;
        repo.set_active_node(&conversation_id, Some(&leaf.id))?;
        repo.load_snapshot(&conversation_id)
    })?;
    state.compaction_cache.invalidate_conversation(&conversation_id);
    Ok(snapshot)
}

#[tauri::command]
pub fn edit_node(
    state: State<'_, AppState>,
    conversation_id: String,
    node_id: String,
    content: String,
) -> AppResult<ConversationSnapshot> {
    if content.trim().is_empty() {
        return Err(AppError::InvalidInput("节点内容不能为空".into()));
    }
    let snapshot = with_conversation_repo(state.inner(), &conversation_id, |repo| {
        conversation_tree::edit_node_copy_subtree(repo, &conversation_id, &node_id, &content)
    })?;
    state.compaction_cache.invalidate_conversation(&conversation_id);
    Ok(snapshot)
}

#[tauri::command]
pub fn delete_node(
    state: State<'_, AppState>,
    conversation_id: String,
    node_id: String,
) -> AppResult<ConversationSnapshot> {
    let snapshot = with_conversation_repo(state.inner(), &conversation_id, |repo| {
        conversation_tree::delete_node_subtree(repo, &conversation_id, &node_id)
    })?;
    state.compaction_cache.invalidate_conversation(&conversation_id);
    Ok(snapshot)
}

#[tauri::command]
pub fn convert_temp_session(
    state: State<'_, AppState>,
    temp_conversation_id: String,
    title: Option<String>,
) -> AppResult<ConversationSnapshot> {
    let current = state.temp_sessions.find_session(&temp_conversation_id)?;
    // 生成中转换会把 streaming 节点写进正式会话，正式会话将永久卡在生成中。
    if current
        .nodes
        .iter()
        .any(|node| node.status == NodeStatus::Streaming)
    {
        return Err(AppError::GenerationInProgress);
    }
    if current.nodes.is_empty() {
        return Err(AppError::InvalidInput(
            "临时会话还没有消息，无需转为正式会话".into(),
        ));
    }
    let mut temp = state.temp_sessions.take_session(&temp_conversation_id)?;
    let new_id = uuid::Uuid::new_v4().to_string();
    let custom_title = title
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if custom_title.is_some() {
        // 显式指定标题视为用户自定义，后续自动话题命名不得覆盖。
        temp.title_source = TitleSource::Manual;
    }
    let title = custom_title.unwrap_or_else(|| temp.summary.title.clone());

    let persisted = state.db.with_conn(|conn| -> AppResult<()> {
        let tx = conn.transaction()?;
        conversion::write_temp_conversation_into_db(&tx, &temp, &new_id, &title)?;
        tx.commit()?;
        Ok(())
    });
    if let Err(err) = persisted {
        // 写库失败时内存会话原样保留，避免用户数据丢失。
        state.temp_sessions.restore_session(temp);
        return Err(err);
    }

    let repo = SqliteConversationRepo::new(&state.db);
    repo.load_snapshot(&new_id)
}

#[tauri::command]
pub fn discard_temp_session(
    state: State<'_, AppState>,
    temp_conversation_id: String,
) -> AppResult<()> {
    state.temp_sessions.discard_session(&temp_conversation_id)
}

/// 会话首条用户消息到达且标题仍为默认值时，用消息前 20 个字符作为标题。
pub(crate) fn rename_default_conversation_title(
    state: &AppState,
    conversation_id: &str,
    first_message: &str,
) -> AppResult<()> {
    with_conversation_repo(state, conversation_id, |repo| {
        let summary = repo.load_summary(conversation_id)?;
        if summary.title != DEFAULT_CONVERSATION_TITLE {
            return Ok(());
        }
        let title = derive_title_from_content(first_message);
        if title.is_empty() {
            return Ok(());
        }
        repo.update_derived_title(conversation_id, &title)?;
        Ok(())
    })
}
