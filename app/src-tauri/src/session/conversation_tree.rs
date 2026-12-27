//! 会话树内核。所有语义只在这里实现一次，由 `ConversationRepo` 的两种实现共用。
//!
//! 语义要点：
//! - 编辑 = 复制子树 + 改根，原支线一行不改；
//! - 重新生成 = 在同一父节点下新建兄弟助手节点；
//! - 删除子树时活跃节点回退到被删节点的父节点；
//! - 上下文只取活跃节点回溯到根的路径。

use std::collections::HashMap;

use crate::error::{AppError, AppResult};
use crate::store::models::{
    ChatRole, ConversationAttachment, ConversationNode, ConversationSnapshot, NodeOrigin,
    NodeStatus,
};

use super::repository::ConversationRepo;
use super::{new_node_id, now_millis};

/// 单个会话允许的最大节点数。
pub const MAX_NODES_PER_CONVERSATION: usize = 5000;
/// 会话树允许的最大层级（根节点为第 1 层）。
pub const MAX_TREE_DEPTH: usize = 500;

/// 校验新增节点后是否超出容量边界；所有写库入口都必须先调用它。
pub fn ensure_capacity(
    nodes: &[ConversationNode],
    parent_id: Option<&str>,
    added_count: usize,
) -> AppResult<()> {
    ensure_capacity_with_limits(
        nodes,
        parent_id,
        added_count,
        MAX_NODES_PER_CONVERSATION,
        MAX_TREE_DEPTH,
    )
}

/// 容量校验的可测试实现：阈值由调用方给出，生产入口固定用上方常量。
pub fn ensure_capacity_with_limits(
    nodes: &[ConversationNode],
    parent_id: Option<&str>,
    added_count: usize,
    max_nodes: usize,
    max_depth: usize,
) -> AppResult<()> {
    if nodes.len() + added_count > max_nodes {
        return Err(AppError::InvalidInput(format!(
            "会话节点数已达上限 {max_nodes}，请新建会话"
        )));
    }
    if parent_path_depth(nodes, parent_id) + 1 > max_depth {
        return Err(AppError::InvalidInput(format!(
            "会话层级过深，已超过 {max_depth} 层，请新建会话"
        )));
    }
    Ok(())
}

/// 在活跃节点下追加子节点；活跃节点为空时作为根节点。
pub fn append_message(
    repo: &dyn ConversationRepo,
    conversation_id: &str,
    role: ChatRole,
    content: &str,
    status: NodeStatus,
) -> AppResult<ConversationNode> {
    let nodes = repo.load_nodes(conversation_id)?;
    let active_node_id = repo.get_active_node_id(conversation_id)?;
    if let Some(active_id) = &active_node_id
        && !nodes.iter().any(|node| &node.id == active_id)
    {
        return Err(AppError::Internal(format!(
            "活跃节点 {active_id} 不在会话 {conversation_id} 中"
        )));
    }
    ensure_capacity(&nodes, active_node_id.as_deref(), 1)?;
    let now = now_millis();
    let node = ConversationNode {
        id: new_node_id(),
        conversation_id: conversation_id.to_string(),
        parent_id: active_node_id.clone(),
        role,
        content: content.to_string(),
        reasoning_content: String::new(),
        status,
        origin: NodeOrigin::Generated,
        copied_from_node_id: None,
        tool_calls: Vec::new(),
        blocks: Vec::new(),
        process_items: Vec::new(),
        attachments: Vec::new(),
        error_message: None,
        generation_meta: serde_json::json!({}),
        created_at: now,
        updated_at: now,
        seq: sibling_max_seq(&nodes, active_node_id.as_deref()) + 1,
    };
    repo.persist_nodes_and_active(conversation_id, std::slice::from_ref(&node), Some(&node.id))?;
    Ok(node)
}

/// 为「首条消息创建会话」准备用户节点与流式助手节点，不落库。
pub fn prepare_exchange(
    conversation_id: &str,
    content: &str,
    attachments: &[ConversationAttachment],
) -> (ConversationNode, ConversationNode) {
    let now = now_millis();
    let user = ConversationNode {
        id: new_node_id(),
        conversation_id: conversation_id.to_string(),
        parent_id: None,
        role: ChatRole::User,
        content: content.to_string(),
        reasoning_content: String::new(),
        status: NodeStatus::Complete,
        origin: NodeOrigin::Generated,
        copied_from_node_id: None,
        tool_calls: Vec::new(),
        blocks: Vec::new(),
        process_items: Vec::new(),
        attachments: attachments.to_vec(),
        error_message: None,
        generation_meta: serde_json::json!({}),
        created_at: now,
        updated_at: now,
        seq: 1,
    };
    let assistant = ConversationNode {
        id: new_node_id(),
        conversation_id: conversation_id.to_string(),
        parent_id: Some(user.id.clone()),
        role: ChatRole::Assistant,
        content: String::new(),
        reasoning_content: String::new(),
        status: NodeStatus::Streaming,
        origin: NodeOrigin::Generated,
        copied_from_node_id: None,
        tool_calls: Vec::new(),
        blocks: Vec::new(),
        process_items: Vec::new(),
        attachments: Vec::new(),
        error_message: None,
        generation_meta: serde_json::json!({}),
        created_at: now,
        updated_at: now,
        seq: 1,
    };
    (user, assistant)
}

/// 在现有会话追加一问一答：校验、用户节点、流式助手节点一次事务写入。
pub fn append_exchange(
    repo: &dyn ConversationRepo,
    conversation_id: &str,
    content: &str,
    attachments: &[ConversationAttachment],
) -> AppResult<(ConversationNode, ConversationNode, Vec<ConversationNode>)> {
    let nodes = repo.load_nodes(conversation_id)?;
    let active_node_id = repo.get_active_node_id(conversation_id)?;
    if let Some(active_id) = &active_node_id
        && !nodes.iter().any(|node| &node.id == active_id)
    {
        return Err(AppError::Internal(format!(
            "活跃节点 {active_id} 不在会话 {conversation_id} 中"
        )));
    }
    if nodes
        .iter()
        .any(|node| node.status == NodeStatus::Streaming)
    {
        return Err(AppError::GenerationInProgress);
    }
    ensure_capacity(&nodes, active_node_id.as_deref(), 2)?;
    let now = now_millis();
    let user = ConversationNode {
        id: new_node_id(),
        conversation_id: conversation_id.to_string(),
        parent_id: active_node_id.clone(),
        role: ChatRole::User,
        content: content.to_string(),
        reasoning_content: String::new(),
        status: NodeStatus::Complete,
        origin: NodeOrigin::Generated,
        copied_from_node_id: None,
        tool_calls: Vec::new(),
        blocks: Vec::new(),
        process_items: Vec::new(),
        attachments: attachments.to_vec(),
        error_message: None,
        generation_meta: serde_json::json!({}),
        created_at: now,
        updated_at: now,
        seq: sibling_max_seq(&nodes, active_node_id.as_deref()) + 1,
    };
    let assistant = ConversationNode {
        id: new_node_id(),
        conversation_id: conversation_id.to_string(),
        parent_id: Some(user.id.clone()),
        role: ChatRole::Assistant,
        content: String::new(),
        reasoning_content: String::new(),
        status: NodeStatus::Streaming,
        origin: NodeOrigin::Generated,
        copied_from_node_id: None,
        tool_calls: Vec::new(),
        blocks: Vec::new(),
        process_items: Vec::new(),
        attachments: Vec::new(),
        error_message: None,
        generation_meta: serde_json::json!({}),
        created_at: now,
        updated_at: now,
        seq: 1,
    };
    repo.persist_nodes_and_active(
        conversation_id,
        &[user.clone(), assistant.clone()],
        Some(&assistant.id),
    )?;
    let mut context = build_context_path_from_nodes(&nodes, active_node_id.as_deref())?;
    context.push(user.clone());
    context.push(assistant.clone());
    Ok((user, assistant, context))
}

fn build_and_persist_exchange_batch(
    repo: &dyn ConversationRepo,
    conversation_id: &str,
    items: Vec<(String, Vec<ConversationAttachment>)>,
) -> AppResult<(
    Vec<ConversationNode>,
    Option<String>,
    Vec<ConversationNode>,
    ConversationNode,
)> {
    if items.is_empty() {
        return Err(AppError::InvalidInput("批量消息不能为空".into()));
    }
    let nodes = repo.load_nodes(conversation_id)?;
    let active_node_id = repo.get_active_node_id(conversation_id)?;
    if let Some(active_id) = &active_node_id
        && !nodes.iter().any(|node| &node.id == active_id)
    {
        return Err(AppError::Internal(format!(
            "活跃节点 {active_id} 不在会话 {conversation_id} 中"
        )));
    }
    if nodes
        .iter()
        .any(|node| node.status == NodeStatus::Streaming)
    {
        return Err(AppError::GenerationInProgress);
    }
    let added_count = items.len() + 1;
    if nodes.len() + added_count > MAX_NODES_PER_CONVERSATION {
        return Err(AppError::InvalidInput(format!(
            "会话节点数已达上限 {MAX_NODES_PER_CONVERSATION}，请新建会话"
        )));
    }
    if parent_path_depth(&nodes, active_node_id.as_deref()) + added_count > MAX_TREE_DEPTH {
        return Err(AppError::InvalidInput(format!(
            "会话层级过深，已超过 {MAX_TREE_DEPTH} 层，请新建会话"
        )));
    }

    let now = now_millis();
    let first_seq = sibling_max_seq(&nodes, active_node_id.as_deref()) + 1;
    let total_items = items.len();
    let mut persisted: Vec<ConversationNode> = Vec::with_capacity(added_count);
    let mut parent_id = active_node_id.clone();
    for (index, (content, attachments)) in items.into_iter().enumerate() {
        let seq = if index == 0 { first_seq } else { 1 };
        let created_at = now + index as i64;
        let user = ConversationNode {
            id: new_node_id(),
            conversation_id: conversation_id.to_string(),
            parent_id,
            role: ChatRole::User,
            content,
            reasoning_content: String::new(),
            status: NodeStatus::Complete,
            origin: NodeOrigin::Generated,
            copied_from_node_id: None,
            tool_calls: Vec::new(),
            blocks: Vec::new(),
            process_items: Vec::new(),
            attachments,
            error_message: None,
            generation_meta: serde_json::json!({}),
            created_at,
            updated_at: created_at,
            seq,
        };
        parent_id = Some(user.id.clone());
        persisted.push(user);
    }
    let assistant_id = new_node_id();
    let assistant = ConversationNode {
        id: assistant_id.clone(),
        conversation_id: conversation_id.to_string(),
        parent_id,
        role: ChatRole::Assistant,
        content: String::new(),
        reasoning_content: String::new(),
        status: NodeStatus::Streaming,
        origin: NodeOrigin::Generated,
        copied_from_node_id: None,
        tool_calls: Vec::new(),
        blocks: Vec::new(),
        process_items: Vec::new(),
        attachments: Vec::new(),
        error_message: None,
        generation_meta: serde_json::json!({}),
        created_at: now + total_items as i64,
        updated_at: now + total_items as i64,
        seq: 1,
    };
    persisted.push(assistant);
    repo.persist_nodes_and_active(conversation_id, &persisted, Some(&assistant_id))?;
    let assistant = persisted
        .pop()
        .ok_or_else(|| AppError::Internal("批量追加缺少助手节点".into()))?;
    Ok((nodes, active_node_id, persisted, assistant))
}

/// 把一批「待发送」用户消息整批串成连续父子链，并只在末尾挂一个流式助手节点。
///
/// 链结构：`active → U1 → U2 → … → Un → A`，`active_node_id` 指向 `A`，
/// 一次事务落库，回放路径天然包含全部用户消息。
pub fn append_exchange_batch(
    repo: &dyn ConversationRepo,
    conversation_id: &str,
    items: &[(String, Vec<ConversationAttachment>)],
) -> AppResult<(Vec<ConversationNode>, ConversationNode, Vec<ConversationNode>)> {
    let (nodes, active_node_id, user_nodes, assistant) =
        build_and_persist_exchange_batch(repo, conversation_id, items.to_vec())?;
    let mut context = build_context_path_from_nodes(&nodes, active_node_id.as_deref())?;
    context.extend(user_nodes.iter().cloned());
    context.push(assistant.clone());
    Ok((user_nodes, assistant, context))
}

/// 命令层发送热路径使用的零额外克隆版本：移入消息所有权，仅返回全部用户节点 id 与助手节点，
/// 不重复读库或构造会被丢弃的上下文副本。
pub fn append_exchange_batch_nodes(
    repo: &dyn ConversationRepo,
    conversation_id: &str,
    items: Vec<(String, Vec<ConversationAttachment>)>,
) -> AppResult<(Vec<String>, ConversationNode)> {
    let (_nodes, _active_node_id, user_nodes, assistant) =
        build_and_persist_exchange_batch(repo, conversation_id, items)?;
    let ids = user_nodes.into_iter().map(|node| node.id).collect();
    Ok((ids, assistant))
}

/// 编辑任意节点：新建同父节点作为新根，递归复制原子树挂到新根下，活跃节点停在新根。
pub fn edit_node_copy_subtree(
    repo: &dyn ConversationRepo,
    conversation_id: &str,
    node_id: &str,
    new_content: &str,
) -> AppResult<ConversationSnapshot> {
    ensure_conversation_not_streaming(repo, conversation_id)?;
    let nodes = repo.load_nodes(conversation_id)?;
    let original = find_node(&nodes, node_id)?.clone();
    let now = now_millis();
    let root_id = new_node_id();
    let parent_id = original.parent_id.clone();
    let new_root = ConversationNode {
        id: root_id.clone(),
        conversation_id: conversation_id.to_string(),
        parent_id: parent_id.clone(),
        role: original.role,
        content: new_content.to_string(),
        reasoning_content: String::new(),
        status: NodeStatus::Complete,
        origin: NodeOrigin::EditedCopy,
        copied_from_node_id: Some(original.id.clone()),
        tool_calls: Vec::new(),
        blocks: Vec::new(),
        process_items: Vec::new(),
        attachments: original.attachments.clone(),
        error_message: None,
        generation_meta: serde_json::json!({}),
        created_at: now,
        updated_at: now,
        seq: sibling_max_seq(&nodes, parent_id.as_deref()) + 1,
    };
    let mut created = vec![new_root];
    copy_descendants(&nodes, &original.id, &root_id, &mut created, now, 0)?;
    ensure_capacity(&nodes, parent_id.as_deref(), created.len())?;
    repo.persist_nodes_and_active(conversation_id, &created, Some(&root_id))?;
    repo.load_snapshot(conversation_id)
}

/// 为指定助手节点在同一父节点下新建兄弟助手节点，旧节点原样保留。
pub fn regenerate_sibling(
    repo: &dyn ConversationRepo,
    conversation_id: &str,
    assistant_node_id: &str,
) -> AppResult<ConversationNode> {
    ensure_conversation_not_streaming(repo, conversation_id)?;
    let nodes = repo.load_nodes(conversation_id)?;
    let original = find_node(&nodes, assistant_node_id)?.clone();
    if original.role != ChatRole::Assistant {
        return Err(AppError::InvalidInput("只有助手消息可以重新生成".into()));
    }
    ensure_capacity(&nodes, original.parent_id.as_deref(), 1)?;
    let now = now_millis();
    let node = ConversationNode {
        id: new_node_id(),
        conversation_id: conversation_id.to_string(),
        parent_id: original.parent_id.clone(),
        role: ChatRole::Assistant,
        content: String::new(),
        reasoning_content: String::new(),
        status: NodeStatus::Streaming,
        origin: NodeOrigin::Regenerated,
        copied_from_node_id: None,
        tool_calls: Vec::new(),
        blocks: Vec::new(),
        process_items: Vec::new(),
        attachments: Vec::new(),
        error_message: None,
        generation_meta: serde_json::json!({}),
        created_at: now,
        updated_at: now,
        seq: sibling_max_seq(&nodes, original.parent_id.as_deref()) + 1,
    };
    repo.persist_nodes_and_active(conversation_id, std::slice::from_ref(&node), Some(&node.id))?;
    Ok(node)
}

/// 删除节点及其整棵子树；若活跃节点在子树内，回退到被删节点的父节点。
pub fn delete_node_subtree(
    repo: &dyn ConversationRepo,
    conversation_id: &str,
    node_id: &str,
) -> AppResult<ConversationSnapshot> {
    ensure_conversation_not_streaming(repo, conversation_id)?;
    let nodes = repo.load_nodes(conversation_id)?;
    let target = find_node(&nodes, node_id)?.clone();
    let removed_ids = collect_subtree_ids(&nodes, node_id);
    let active_node_id = repo.get_active_node_id(conversation_id)?;
    let next_active = match &active_node_id {
        Some(active) if removed_ids.iter().any(|id| id == active) => target.parent_id.clone(),
        _ => active_node_id,
    };
    repo.remove_nodes_and_set_active(conversation_id, &removed_ids, next_active.as_deref())?;
    repo.load_snapshot(conversation_id)
}

/// 从某个节点出发，取该分支下 `updated_at` 最新的叶子节点。
pub fn latest_leaf_of_branch(
    repo: &dyn ConversationRepo,
    conversation_id: &str,
    node_id: &str,
) -> AppResult<ConversationNode> {
    let nodes = repo.load_nodes(conversation_id)?;
    find_node(&nodes, node_id)?;
    let subtree_ids = collect_subtree_ids(&nodes, node_id);
    let leaf = nodes
        .iter()
        .filter(|node| subtree_ids.iter().any(|id| id == &node.id))
        .filter(|node| {
            !nodes
                .iter()
                .any(|candidate| candidate.parent_id.as_deref() == Some(node.id.as_str()))
        })
        .max_by_key(|node| (node.updated_at, node.seq))
        .cloned()
        .ok_or_else(|| AppError::Internal("会话树中没有叶子节点".into()))?;
    Ok(leaf)
}

fn build_context_path_from_nodes(
    nodes: &[ConversationNode],
    active_node_id: Option<&str>,
) -> AppResult<Vec<ConversationNode>> {
    let Some(active_id) = active_node_id else {
        return Ok(Vec::new());
    };
    let by_id: HashMap<&str, &ConversationNode> =
        nodes.iter().map(|node| (node.id.as_str(), node)).collect();
    let mut path = Vec::new();
    let mut cursor = Some(active_id);
    let mut hops = 0_usize;
    while let Some(node_id) = cursor {
        let node = by_id
            .get(node_id)
            .copied()
            .ok_or_else(|| AppError::Internal(format!("会话树断裂，节点 {node_id} 缺失")))?;
        cursor = node.parent_id.as_deref();
        path.push(node.clone());
        hops += 1;
        if hops > 10_000 {
            return Err(AppError::Internal("会话树层级异常".into()));
        }
    }
    path.reverse();
    Ok(path)
}

/// 请求上下文：从活跃节点回溯到根，只含活跃路径。
pub fn load_context_path(
    repo: &dyn ConversationRepo,
    conversation_id: &str,
) -> AppResult<Vec<ConversationNode>> {
    let nodes = repo.load_nodes(conversation_id)?;
    let active_node_id = repo.get_active_node_id(conversation_id)?;
    build_context_path_from_nodes(&nodes, active_node_id.as_deref())
}

/// 会话中存在流式节点时，编辑/删除/重生成/删除会话都应被拒绝。
pub fn ensure_conversation_not_streaming(
    repo: &dyn ConversationRepo,
    conversation_id: &str,
) -> AppResult<()> {
    let nodes = repo.load_nodes(conversation_id)?;
    if nodes
        .iter()
        .any(|node| node.status == NodeStatus::Streaming)
    {
        return Err(AppError::GenerationInProgress);
    }
    Ok(())
}

/// 把该会话里已失去生成任务的流式节点标记为中断。
///
/// 前端刷新后旧的事件通道已失效，若对应生成任务不复存在，
/// 节点会永远停在“生成中”，因此加载会话前先做一次修复。
pub fn interrupt_streaming_nodes(
    repo: &dyn ConversationRepo,
    conversation_id: &str,
) -> AppResult<()> {
    let nodes = repo.load_nodes(conversation_id)?;
    let now = now_millis();
    for node in nodes
        .iter()
        .filter(|node| node.status == NodeStatus::Streaming)
    {
        let mut repaired = node.clone();
        repaired.status = NodeStatus::Interrupted;
        repaired.updated_at = now;
        repo.save_node(conversation_id, &repaired)?;
    }
    Ok(())
}

fn find_node<'a>(nodes: &'a [ConversationNode], node_id: &str) -> AppResult<&'a ConversationNode> {
    nodes
        .iter()
        .find(|node| node.id == node_id)
        .ok_or_else(|| AppError::NotFound(format!("节点 {node_id} 不存在")))
}

/// 父节点回溯到根的层数；父节点为空（或已在树中断裂）时为 0。
fn parent_path_depth(nodes: &[ConversationNode], parent_id: Option<&str>) -> usize {
    let Some(mut current_id) = parent_id else {
        return 0;
    };
    let by_id: HashMap<&str, Option<&str>> = nodes
        .iter()
        .map(|node| (node.id.as_str(), node.parent_id.as_deref()))
        .collect();
    let mut depth = 0_usize;
    while let Some(&next_parent) = by_id.get(current_id) {
        depth += 1;
        if depth > nodes.len() {
            break;
        }
        match next_parent {
            Some(parent) => current_id = parent,
            None => break,
        }
    }
    depth
}

fn sibling_max_seq(nodes: &[ConversationNode], parent_id: Option<&str>) -> i64 {
    nodes
        .iter()
        .filter(|node| node.parent_id.as_deref() == parent_id)
        .map(|node| node.seq)
        .max()
        .unwrap_or(0)
}

fn collect_subtree_ids(nodes: &[ConversationNode], root_id: &str) -> Vec<String> {
    let mut collected = vec![root_id.to_string()];
    let mut index = 0;
    while index < collected.len() {
        let current_id = collected[index].clone();
        index += 1;
        for node in nodes {
            if node.parent_id.as_deref() == Some(current_id.as_str()) {
                collected.push(node.id.clone());
            }
        }
    }
    collected
}

fn copy_descendants(
    nodes: &[ConversationNode],
    original_parent_id: &str,
    new_parent_id: &str,
    created: &mut Vec<ConversationNode>,
    now: i64,
    depth: usize,
) -> AppResult<()> {
    if depth > 1_000 {
        return Err(AppError::Internal("会话树层级过深，无法复制".into()));
    }
    for child in nodes
        .iter()
        .filter(|node| node.parent_id.as_deref() == Some(original_parent_id))
    {
        let new_id = new_node_id();
        created.push(ConversationNode {
            id: new_id.clone(),
            conversation_id: child.conversation_id.clone(),
            parent_id: Some(new_parent_id.to_string()),
            role: child.role,
            content: child.content.clone(),
            reasoning_content: child.reasoning_content.clone(),
            status: child.status,
            origin: NodeOrigin::Copied,
            copied_from_node_id: Some(child.id.clone()),
            tool_calls: child.tool_calls.clone(),
            blocks: child.blocks.clone(),
            process_items: child.process_items.clone(),
            attachments: child.attachments.clone(),
            error_message: child.error_message.clone(),
            generation_meta: child.generation_meta.clone(),
            created_at: now,
            updated_at: now,
            seq: child.seq,
        });
        copy_descendants(nodes, &child.id, &new_id, created, now, depth + 1)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::db::Database;
    use crate::store::migration;
    use crate::store::{conversation_store, node_store};

    use super::super::conversion;
    use super::super::repository::{SqliteConversationRepo, TempConversationRepo};
    use super::super::session_registry::SessionRegistry;
    use super::super::temp_session_store::TempSessionStore;
    use crate::error::AppResult;

    fn setup_database() -> Database {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| -> AppResult<()> {
                migration::run_migrations(conn)?;
                Ok(())
            })
            .expect("迁移失败");
        database
    }

    fn create_persistent_conversation(database: &Database) -> String {
        database
            .with_conn(|conn| conversation_store::create_conversation_in_db(conn, "测试会话"))
            .expect("创建会话失败")
            .id
    }

    fn node_ids(nodes: &[ConversationNode]) -> Vec<String> {
        nodes.iter().map(|node| node.id.clone()).collect()
    }

    #[test]
    fn append_message_links_parents_and_seq() {
        let database = setup_database();
        let conversation_id = create_persistent_conversation(&database);
        let repo = SqliteConversationRepo::new(&database);

        let user = append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "第一条",
            NodeStatus::Complete,
        )
        .expect("追加根节点失败");
        assert_eq!(user.parent_id, None);
        assert_eq!(user.seq, 1);
        assert_eq!(user.origin, NodeOrigin::Generated);

        let assistant = append_message(
            &repo,
            &conversation_id,
            ChatRole::Assistant,
            "回复",
            NodeStatus::Complete,
        )
        .expect("追加子节点失败");
        assert_eq!(assistant.parent_id.as_deref(), Some(user.id.as_str()));
        assert_eq!(assistant.seq, 1);

        let path = load_context_path(&repo, &conversation_id).expect("上下文回溯失败");
        assert_eq!(node_ids(&path), vec![user.id.clone(), assistant.id.clone()]);
        assert_eq!(
            repo.get_active_node_id(&conversation_id)
                .expect("读取活跃节点失败"),
            Some(assistant.id)
        );

        let stored = database
            .with_conn(|conn| node_store::list_nodes_of_conversation(conn, &conversation_id))
            .expect("读取节点失败");
        assert_eq!(stored.len(), 2);
    }

    #[test]
    fn append_exchange_batch_chains_users_into_one_turn() {
        let database = setup_database();
        let conversation_id = create_persistent_conversation(&database);
        let repo = SqliteConversationRepo::new(&database);
        let first_user = append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "先跑起来",
            NodeStatus::Complete,
        )
        .expect("首轮用户失败");
        let first_assistant = append_message(
            &repo,
            &conversation_id,
            ChatRole::Assistant,
            "首轮回复",
            NodeStatus::Complete,
        )
        .expect("首轮助手失败");

        let items = vec![
            ("第一条补充".to_string(), Vec::new()),
            ("第二条补充".to_string(), Vec::new()),
            ("第三条补充".to_string(), Vec::new()),
        ];
        let (users, assistant, context) =
            append_exchange_batch(&repo, &conversation_id, &items).expect("批量追加失败");
        assert_eq!(users.len(), 3);
        assert_eq!(users[0].parent_id.as_deref(), Some(first_assistant.id.as_str()));
        assert_eq!(first_user.parent_id, None);
        assert_eq!(users[1].parent_id.as_deref(), Some(users[0].id.as_str()));
        assert_eq!(users[2].parent_id.as_deref(), Some(users[1].id.as_str()));
        assert_eq!(assistant.parent_id.as_deref(), Some(users[2].id.as_str()));
        assert_eq!(assistant.role, ChatRole::Assistant);
        assert_eq!(assistant.status, NodeStatus::Streaming);
        assert_eq!(context[context.len() - 1].id, assistant.id);
        assert_eq!(context[context.len() - 2].id, users[2].id);
        assert_eq!(context[context.len() - 3].id, users[1].id);
        assert_eq!(context[context.len() - 4].id, users[0].id);
        assert_eq!(
            repo.get_active_node_id(&conversation_id).expect("读取活跃节点"),
            Some(assistant.id)
        );

        // 仍处于流式状态时拒绝再次追加（防并发双写）。
        let rejected = append_exchange_batch(&repo, &conversation_id, &items);
        assert!(matches!(rejected, Err(AppError::GenerationInProgress)));

        let rejected_empty = append_exchange_batch(&repo, &conversation_id, &[]);
        assert!(matches!(rejected_empty, Err(AppError::InvalidInput(_))));
    }

    #[test]
    fn append_exchange_batch_nodes_returns_chained_ids_without_reloading() {
        let database = setup_database();
        let conversation_id = create_persistent_conversation(&database);
        let repo = SqliteConversationRepo::new(&database);
        let _u0 = append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "首轮",
            NodeStatus::Complete,
        )
        .expect("首轮用户失败");
        let a0 = append_message(
            &repo,
            &conversation_id,
            ChatRole::Assistant,
            "首轮答复",
            NodeStatus::Complete,
        )
        .expect("首轮助手失败");

        let items = vec![
            ("补充一".to_string(), Vec::new()),
            ("补充二".to_string(), Vec::new()),
        ];
        let (ids, assistant) =
            append_exchange_batch_nodes(&repo, &conversation_id, items).expect("批量发送失败");
        assert_eq!(ids.len(), 2);
        assert_eq!(assistant.parent_id.as_deref(), Some(ids[1].as_str()));
        let context = load_context_path(&repo, &conversation_id).expect("加载上下文失败");
        assert_eq!(context.len(), 5);
        assert_eq!(context[1].id, a0.id);
        assert_eq!(context[2].id, ids[0]);
        assert_eq!(context[3].id, ids[1]);
        assert_eq!(context[4].id, assistant.id);
    }

    #[test]
    fn edit_middle_node_copies_subtree_and_context_stops_at_new_root() {
        let database = setup_database();
        let conversation_id = create_persistent_conversation(&database);
        let repo = SqliteConversationRepo::new(&database);

        let user_one = append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "u1",
            NodeStatus::Complete,
        )
        .unwrap();
        let assistant_one = append_message(
            &repo,
            &conversation_id,
            ChatRole::Assistant,
            "a1",
            NodeStatus::Complete,
        )
        .unwrap();
        let user_two = append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "u2",
            NodeStatus::Complete,
        )
        .unwrap();
        let assistant_two = append_message(
            &repo,
            &conversation_id,
            ChatRole::Assistant,
            "a2",
            NodeStatus::Complete,
        )
        .unwrap();

        let snapshot = edit_node_copy_subtree(&repo, &conversation_id, &user_two.id, "u2-改过")
            .expect("编辑节点失败");

        let new_root_id = snapshot.active_node_id.clone().expect("活跃节点应停在新根");
        let new_root = snapshot
            .nodes
            .iter()
            .find(|node| node.id == new_root_id)
            .expect("找不到新根节点");
        assert_eq!(new_root.content, "u2-改过");
        assert_eq!(
            new_root.parent_id.as_deref(),
            Some(assistant_one.id.as_str())
        );
        assert_eq!(new_root.origin, NodeOrigin::EditedCopy);
        assert_eq!(
            new_root.copied_from_node_id.as_deref(),
            Some(user_two.id.as_str())
        );

        let copied_assistant = snapshot
            .nodes
            .iter()
            .find(|node| node.copied_from_node_id.as_deref() == Some(assistant_two.id.as_str()))
            .expect("子孙节点应被复制");
        assert_eq!(copied_assistant.origin, NodeOrigin::Copied);
        assert_eq!(
            copied_assistant.parent_id.as_deref(),
            Some(new_root_id.as_str())
        );
        assert_eq!(copied_assistant.content, "a2");

        // 原支线一行不改
        assert!(
            snapshot
                .nodes
                .iter()
                .any(|node| node.id == assistant_two.id)
        );
        assert_eq!(snapshot.nodes.len(), 6);

        // 上下文边界：只到新根，不含复制来的子孙
        let path = load_context_path(&repo, &conversation_id).expect("上下文回溯失败");
        assert_eq!(
            node_ids(&path),
            vec![user_one.id, assistant_one.id, new_root_id]
        );
    }

    #[test]
    fn delete_subtree_falls_back_to_parent() {
        let database = setup_database();
        let conversation_id = create_persistent_conversation(&database);
        let repo = SqliteConversationRepo::new(&database);

        let user_one = append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "u1",
            NodeStatus::Complete,
        )
        .unwrap();
        let assistant_one = append_message(
            &repo,
            &conversation_id,
            ChatRole::Assistant,
            "a1",
            NodeStatus::Complete,
        )
        .unwrap();
        append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "u2",
            NodeStatus::Complete,
        )
        .unwrap();
        append_message(
            &repo,
            &conversation_id,
            ChatRole::Assistant,
            "a2",
            NodeStatus::Complete,
        )
        .unwrap();

        let snapshot =
            delete_node_subtree(&repo, &conversation_id, &assistant_one.id).expect("删除子树失败");
        assert_eq!(node_ids(&snapshot.nodes), vec![user_one.id.clone()]);
        assert_eq!(snapshot.active_node_id, Some(user_one.id));
    }

    #[test]
    fn delete_root_clears_active_node() {
        let database = setup_database();
        let conversation_id = create_persistent_conversation(&database);
        let repo = SqliteConversationRepo::new(&database);

        let root = append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "root",
            NodeStatus::Complete,
        )
        .unwrap();
        append_message(
            &repo,
            &conversation_id,
            ChatRole::Assistant,
            "a1",
            NodeStatus::Complete,
        )
        .unwrap();

        let snapshot = delete_node_subtree(&repo, &conversation_id, &root.id).unwrap();
        assert!(snapshot.nodes.is_empty());
        assert_eq!(snapshot.active_node_id, None);
    }

    #[test]
    fn delete_outside_active_branch_keeps_active() {
        let database = setup_database();
        let conversation_id = create_persistent_conversation(&database);
        let repo = SqliteConversationRepo::new(&database);

        append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "u1",
            NodeStatus::Complete,
        )
        .unwrap();
        append_message(
            &repo,
            &conversation_id,
            ChatRole::Assistant,
            "a1",
            NodeStatus::Complete,
        )
        .unwrap();
        let user_two = append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "u2",
            NodeStatus::Complete,
        )
        .unwrap();
        let assistant_two = append_message(
            &repo,
            &conversation_id,
            ChatRole::Assistant,
            "a2",
            NodeStatus::Complete,
        )
        .unwrap();

        let edited =
            edit_node_copy_subtree(&repo, &conversation_id, &user_two.id, "u2-改过").unwrap();
        let edited_root = edited.active_node_id.clone().expect("编辑后应有活跃节点");

        let snapshot = delete_node_subtree(&repo, &conversation_id, &assistant_two.id)
            .expect("删除旧支线失败");
        assert_eq!(snapshot.active_node_id, Some(edited_root));
    }

    #[test]
    fn regenerate_creates_sibling_and_keeps_old_reply() {
        let database = setup_database();
        let conversation_id = create_persistent_conversation(&database);
        let repo = SqliteConversationRepo::new(&database);

        let user = append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "问",
            NodeStatus::Complete,
        )
        .unwrap();
        let assistant = append_message(
            &repo,
            &conversation_id,
            ChatRole::Assistant,
            "旧回复",
            NodeStatus::Complete,
        )
        .unwrap();

        let regenerated =
            regenerate_sibling(&repo, &conversation_id, &assistant.id).expect("重新生成失败");
        assert_eq!(regenerated.parent_id.as_deref(), Some(user.id.as_str()));
        assert_eq!(regenerated.origin, NodeOrigin::Regenerated);
        assert_eq!(regenerated.status, NodeStatus::Streaming);
        assert_eq!(regenerated.seq, assistant.seq + 1);

        let nodes = repo.load_nodes(&conversation_id).unwrap();
        assert!(
            nodes
                .iter()
                .any(|node| node.id == assistant.id && node.content == "旧回复")
        );
        assert_eq!(
            repo.get_active_node_id(&conversation_id).unwrap(),
            Some(regenerated.id)
        );
    }

    #[test]
    fn streaming_node_blocks_mutation() {
        let database = setup_database();
        let conversation_id = create_persistent_conversation(&database);
        let repo = SqliteConversationRepo::new(&database);

        let user = append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "问",
            NodeStatus::Complete,
        )
        .unwrap();
        let assistant = append_message(
            &repo,
            &conversation_id,
            ChatRole::Assistant,
            "",
            NodeStatus::Streaming,
        )
        .unwrap();

        for result in [
            edit_node_copy_subtree(&repo, &conversation_id, &user.id, "改").map(|_| ()),
            delete_node_subtree(&repo, &conversation_id, &assistant.id).map(|_| ()),
            regenerate_sibling(&repo, &conversation_id, &assistant.id).map(|_| ()),
        ] {
            assert!(matches!(result, Err(AppError::GenerationInProgress)));
        }
    }

    #[test]
    fn latest_leaf_of_branch_returns_newest_leaf() {
        let database = setup_database();
        let conversation_id = create_persistent_conversation(&database);
        let repo = SqliteConversationRepo::new(&database);

        let user = append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "u1",
            NodeStatus::Complete,
        )
        .unwrap();
        let branch_a = append_message(
            &repo,
            &conversation_id,
            ChatRole::Assistant,
            "a1",
            NodeStatus::Complete,
        )
        .unwrap();
        let leaf_a = append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "u2",
            NodeStatus::Complete,
        )
        .unwrap();

        repo.set_active_node(&conversation_id, Some(&user.id))
            .unwrap();
        let branch_b = append_message(
            &repo,
            &conversation_id,
            ChatRole::Assistant,
            "a3",
            NodeStatus::Complete,
        )
        .unwrap();
        let leaf_b = append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "u3",
            NodeStatus::Complete,
        )
        .unwrap();

        assert_eq!(
            latest_leaf_of_branch(&repo, &conversation_id, &branch_a.id)
                .unwrap()
                .id,
            leaf_a.id
        );
        assert_eq!(
            latest_leaf_of_branch(&repo, &conversation_id, &branch_b.id)
                .unwrap()
                .id,
            leaf_b.id
        );
    }

    #[test]
    fn activating_branch_moves_active_to_leaf_and_changes_context() {
        let database = setup_database();
        let conversation_id = create_persistent_conversation(&database);
        let repo = SqliteConversationRepo::new(&database);

        let user = append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "u1",
            NodeStatus::Complete,
        )
        .unwrap();
        let branch_a = append_message(
            &repo,
            &conversation_id,
            ChatRole::Assistant,
            "a1",
            NodeStatus::Complete,
        )
        .unwrap();
        let leaf_a = append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "u2",
            NodeStatus::Complete,
        )
        .unwrap();

        repo.set_active_node(&conversation_id, Some(&user.id))
            .unwrap();
        let branch_b = append_message(
            &repo,
            &conversation_id,
            ChatRole::Assistant,
            "a3",
            NodeStatus::Complete,
        )
        .unwrap();
        let leaf_b = append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "u3",
            NodeStatus::Complete,
        )
        .unwrap();

        let target = latest_leaf_of_branch(&repo, &conversation_id, &branch_a.id).unwrap();
        repo.set_active_node(&conversation_id, Some(&target.id))
            .unwrap();
        let path = load_context_path(&repo, &conversation_id).unwrap();
        assert_eq!(
            node_ids(&path),
            vec![user.id.clone(), branch_a.id.clone(), leaf_a.id.clone()]
        );

        let target_b = latest_leaf_of_branch(&repo, &conversation_id, &branch_b.id).unwrap();
        repo.set_active_node(&conversation_id, Some(&target_b.id))
            .unwrap();
        let path = load_context_path(&repo, &conversation_id).unwrap();
        assert_eq!(node_ids(&path), vec![user.id, branch_b.id, leaf_b.id]);
    }

    #[test]
    fn temp_session_shares_tree_semantics_and_stays_out_of_database() {
        let database = setup_database();
        let store = TempSessionStore::new();
        let snapshot = store.create_session(Some("临时会话")).unwrap();
        let conversation_id = snapshot.conversation.id.clone();
        assert!(SessionRegistry::is_temp_id(&conversation_id));
        assert!(snapshot.conversation.is_temp);

        let repo = TempConversationRepo::new(&store);
        append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "u1",
            NodeStatus::Complete,
        )
        .unwrap();
        append_message(
            &repo,
            &conversation_id,
            ChatRole::Assistant,
            "a1",
            NodeStatus::Complete,
        )
        .unwrap();
        let user_two = append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "u2",
            NodeStatus::Complete,
        )
        .unwrap();
        append_message(
            &repo,
            &conversation_id,
            ChatRole::Assistant,
            "a2",
            NodeStatus::Complete,
        )
        .unwrap();

        let edited =
            edit_node_copy_subtree(&repo, &conversation_id, &user_two.id, "u2-改过").unwrap();
        assert_eq!(edited.nodes.len(), 6);
        let new_root_id = edited.active_node_id.clone().unwrap();
        let context = load_context_path(&repo, &conversation_id).unwrap();
        assert_eq!(
            context.last().map(|node| node.id.clone()),
            Some(new_root_id)
        );

        let count = database
            .with_conn(|conn| -> AppResult<i64> {
                Ok(conn.query_row("SELECT COUNT(*) FROM conversations", [], |row| row.get(0))?)
            })
            .unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn capacity_limits_reject_and_leave_tree_unchanged() {
        let database = setup_database();
        let conversation_id = create_persistent_conversation(&database);
        let repo = SqliteConversationRepo::new(&database);

        append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "u1",
            NodeStatus::Complete,
        )
        .unwrap();
        let assistant = append_message(
            &repo,
            &conversation_id,
            ChatRole::Assistant,
            "a1",
            NodeStatus::Complete,
        )
        .unwrap();
        let leaf = append_message(
            &repo,
            &conversation_id,
            ChatRole::User,
            "u2",
            NodeStatus::Complete,
        )
        .unwrap();

        let nodes = repo.load_nodes(&conversation_id).unwrap();
        assert_eq!(nodes.len(), 3);

        // 节点数上限：3 + 1 超过 3。
        let error = ensure_capacity_with_limits(&nodes, Some(&leaf.id), 1, 3, 10).unwrap_err();
        assert!(matches!(error, AppError::InvalidInput(_)));
        assert_eq!(
            error.to_string(),
            "参数错误: 会话节点数已达上限 3，请新建会话"
        );

        // 编辑复制按整棵子树计数：3 + 2 同样超限。
        assert!(ensure_capacity_with_limits(&nodes, Some(&leaf.id), 2, 3, 10).is_err());

        // 层级上限：leaf 是第 3 层，再挂子节点为第 4 层，超过 2。
        let error = ensure_capacity_with_limits(&nodes, Some(&leaf.id), 1, 100, 2).unwrap_err();
        assert!(matches!(error, AppError::InvalidInput(_)));
        assert_eq!(
            error.to_string(),
            "参数错误: 会话层级过深，已超过 2 层，请新建会话"
        );

        // 正常范围通过：边界值恰好等于上限也允许。
        ensure_capacity_with_limits(&nodes, Some(&assistant.id), 1, 10, 3).unwrap();
        ensure_capacity_with_limits(&nodes, None, 1, 10, 1).unwrap();

        // 被拒绝期间没有写入任何节点，活跃节点也没有变化。
        assert_eq!(repo.load_nodes(&conversation_id).unwrap().len(), 3);
        assert_eq!(
            repo.get_active_node_id(&conversation_id).unwrap(),
            Some(leaf.id)
        );
    }

    #[test]
    fn capacity_constants_are_not_relaxed_for_production() {
        assert_eq!(MAX_NODES_PER_CONVERSATION, 5000);
        assert_eq!(MAX_TREE_DEPTH, 500);
    }

    #[test]
    fn convert_temp_session_persists_nodes_and_active_node() {
        let database = setup_database();
        let store = TempSessionStore::new();
        let snapshot = store.create_session(Some("临时会话")).unwrap();
        let temp_id = snapshot.conversation.id.clone();
        let repo = TempConversationRepo::new(&store);

        let user_one =
            append_message(&repo, &temp_id, ChatRole::User, "u1", NodeStatus::Complete).unwrap();
        let assistant_one = append_message(
            &repo,
            &temp_id,
            ChatRole::Assistant,
            "a1",
            NodeStatus::Complete,
        )
        .unwrap();
        let user_two =
            append_message(&repo, &temp_id, ChatRole::User, "u2", NodeStatus::Complete).unwrap();

        let temp = store.take_session(&temp_id).expect("取出临时会话失败");
        let new_id = uuid::Uuid::new_v4().to_string();
        database
            .with_conn(|conn| -> AppResult<()> {
                let tx = conn.transaction()?;
                conversion::write_temp_conversation_into_db(&tx, &temp, &new_id, "转正会话")?;
                tx.commit()?;
                Ok(())
            })
            .expect("转换临时会话失败");

        let stored_repo = SqliteConversationRepo::new(&database);
        let summary = stored_repo.load_summary(&new_id).unwrap();
        assert_eq!(summary.title, "转正会话");
        let nodes = stored_repo.load_nodes(&new_id).unwrap();
        assert_eq!(nodes.len(), 3);
        assert_eq!(
            stored_repo.get_active_node_id(&new_id).unwrap(),
            Some(user_two.id.clone())
        );
        let assistant_stored = nodes
            .iter()
            .find(|node| node.id == assistant_one.id)
            .expect("节点应保留");
        assert_eq!(
            assistant_stored.parent_id.as_deref(),
            Some(user_one.id.as_str())
        );
        assert!(!store.contains_session(&temp_id));
    }
}
