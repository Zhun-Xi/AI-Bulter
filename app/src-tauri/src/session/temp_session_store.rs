//! 临时会话：唯一权威是进程内存，绝不写入 SQLite，直到显式转为正式会话。

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};

use crate::error::{AppError, AppResult};
use crate::store::models::{
    ChatRole, ConversationNode, ConversationSnapshot, ConversationSummary, MessageBlock,
    NodeStatus, SummaryItem, shorten_preview,
};

use super::{DEFAULT_CONVERSATION_TITLE, TEMP_ID_PREFIX, TitleSource, now_millis};

#[derive(Debug, Clone)]
pub struct TempConversation {
    pub summary: ConversationSummary,
    pub nodes: Vec<ConversationNode>,
    pub active_node_id: Option<String>,
    /// 标题来源；仅内存使用，转正式会话时写入数据库。
    pub title_source: TitleSource,
}

pub struct TempSessionStore {
    sessions: Mutex<HashMap<String, TempConversation>>,
}

impl Default for TempSessionStore {
    fn default() -> Self {
        Self::new()
    }
}

impl TempSessionStore {
    pub fn new() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
        }
    }

    pub fn create_session(&self, title: Option<&str>) -> AppResult<ConversationSnapshot> {
        let now = now_millis();
        let id = format!("{TEMP_ID_PREFIX}{}", uuid::Uuid::new_v4());
        let title_was_explicit = title.map(str::trim).is_some_and(|value| !value.is_empty());
        let title = title
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(DEFAULT_CONVERSATION_TITLE)
            .to_string();
        let title_source = if title_was_explicit {
            TitleSource::Manual
        } else {
            TitleSource::Derived
        };
        let session = TempConversation {
            summary: ConversationSummary {
                id: id.clone(),
                title,
                is_pinned: false,
                is_temp: true,
                preview: String::new(),
                has_messages: false,
                last_message_at: now,
                created_at: now,
                updated_at: now,
                folder_id: None,
            },
            nodes: Vec::new(),
            active_node_id: None,
            title_source,
        };
        let snapshot = to_snapshot(&session);
        self.lock()?.insert(id, session);
        Ok(snapshot)
    }

    /// 首条消息到达时创建临时会话：会话与节点在同一把锁内落地。
    pub fn create_session_with_nodes(
        &self,
        conversation_id: &str,
        title: &str,
        nodes: &[ConversationNode],
        active_node_id: Option<&str>,
    ) -> AppResult<ConversationSnapshot> {
        let now = now_millis();
        let id = conversation_id.to_string();
        let title = title.trim();
        let title = if title.is_empty() {
            DEFAULT_CONVERSATION_TITLE
        } else {
            title
        };
        let mut stored_nodes = nodes.to_vec();
        for node in &mut stored_nodes {
            node.conversation_id = id.clone();
        }
        let mut session = TempConversation {
            summary: ConversationSummary {
                id: id.clone(),
                title: title.to_string(),
                is_pinned: false,
                is_temp: true,
                preview: String::new(),
                has_messages: !stored_nodes.is_empty(),
                last_message_at: now,
                created_at: now,
                updated_at: now,
                folder_id: None,
            },
            nodes: stored_nodes,
            active_node_id: active_node_id.map(str::to_string),
            title_source: TitleSource::Derived,
        };
        refresh_summary(&mut session);
        let snapshot = to_snapshot(&session);
        self.lock()?.insert(id, session);
        Ok(snapshot)
    }

    pub fn find_session(&self, conversation_id: &str) -> AppResult<TempConversation> {
        self.lock()?
            .get(conversation_id)
            .cloned()
            .ok_or_else(|| AppError::NotFound(format!("临时会话 {conversation_id} 不存在")))
    }

    pub fn contains_session(&self, conversation_id: &str) -> bool {
        self.lock()
            .map(|sessions| sessions.contains_key(conversation_id))
            .unwrap_or(false)
    }

    /// 内存临时会话中是否存在用户节点（供「是否为新用户」判定；草稿不算）。
    pub fn has_any_user_node(&self) -> bool {
        self.lock()
            .map(|sessions| {
                sessions.values().any(|session| {
                    session
                        .nodes
                        .iter()
                        .any(|node| node.role == ChatRole::User)
                })
            })
            .unwrap_or(false)
    }

    pub fn list_summaries(&self, query: Option<&str>) -> AppResult<Vec<ConversationSummary>> {
        let sessions = self.lock()?;
        let keyword = query.map(|value| value.trim().to_lowercase());
        let mut summaries = sessions
            .values()
            .filter(|session| !session.nodes.is_empty())
            .filter(|session| match &keyword {
                Some(keyword) if !keyword.is_empty() => {
                    session.summary.title.to_lowercase().contains(keyword)
                        || session
                            .nodes
                            .iter()
                            .any(|node| node.content.to_lowercase().contains(keyword))
                }
                _ => true,
            })
            .map(|session| session.summary.clone())
            .collect::<Vec<_>>();
        summaries.sort_by(|left, right| {
            right
                .is_pinned
                .cmp(&left.is_pinned)
                .then(right.last_message_at.cmp(&left.last_message_at))
                .then(right.updated_at.cmp(&left.updated_at))
        });
        Ok(summaries)
    }

    pub fn rename_session(
        &self,
        conversation_id: &str,
        title: &str,
    ) -> AppResult<ConversationSummary> {
        let mut sessions = self.lock()?;
        let session = sessions
            .get_mut(conversation_id)
            .ok_or_else(|| AppError::NotFound(format!("临时会话 {conversation_id} 不存在")))?;
        session.summary.title = title.to_string();
        session.title_source = TitleSource::Manual;
        session.summary.updated_at = now_millis();
        Ok(session.summary.clone())
    }

    pub fn set_pinned(
        &self,
        conversation_id: &str,
        pinned: bool,
    ) -> AppResult<ConversationSummary> {
        let mut sessions = self.lock()?;
        let session = sessions
            .get_mut(conversation_id)
            .ok_or_else(|| AppError::NotFound(format!("临时会话 {conversation_id} 不存在")))?;
        session.summary.is_pinned = pinned;
        session.summary.updated_at = now_millis();
        Ok(session.summary.clone())
    }

    /// 置顶状态由后端取反，前端不再计算目标值。
    pub fn toggle_pinned(&self, conversation_id: &str) -> AppResult<ConversationSummary> {
        let mut sessions = self.lock()?;
        let session = sessions
            .get_mut(conversation_id)
            .ok_or_else(|| AppError::NotFound(format!("临时会话 {conversation_id} 不存在")))?;
        session.summary.is_pinned = !session.summary.is_pinned;
        session.summary.updated_at = now_millis();
        Ok(session.summary.clone())
    }

    /// 取出并移除会话（转换失败时调用方负责 `restore_session` 放回）。
    pub fn take_session(&self, conversation_id: &str) -> AppResult<TempConversation> {
        self.lock()?
            .remove(conversation_id)
            .ok_or_else(|| AppError::NotFound(format!("临时会话 {conversation_id} 不存在")))
    }

    pub fn restore_session(&self, session: TempConversation) {
        if let Ok(mut sessions) = self.lock() {
            sessions.insert(session.summary.id.clone(), session);
        }
    }

    pub fn discard_session(&self, conversation_id: &str) -> AppResult<()> {
        self.lock()?.remove(conversation_id);
        Ok(())
    }

    /// 追加节点并设置活跃节点；`nodes` 中同 id 的节点会被覆盖。
    pub fn upsert_nodes_and_set_active(
        &self,
        conversation_id: &str,
        nodes: &[ConversationNode],
        active_node_id: Option<&str>,
    ) -> AppResult<()> {
        self.update_session(conversation_id, |session| {
            for node in nodes {
                session.nodes.retain(|existing| existing.id != node.id);
                session.nodes.push(node.clone());
            }
            session.active_node_id = active_node_id.map(str::to_string);
            let now = now_millis();
            session.summary.updated_at = now;
            session.summary.last_message_at = now;
            refresh_summary(session);
        })
    }

    pub fn remove_nodes_and_set_active(
        &self,
        conversation_id: &str,
        node_ids: &[String],
        active_node_id: Option<&str>,
    ) -> AppResult<()> {
        self.update_session(conversation_id, |session| {
            session
                .nodes
                .retain(|node| !node_ids.iter().any(|id| id == &node.id));
            session.active_node_id = active_node_id.map(str::to_string);
            session.summary.updated_at = now_millis();
            refresh_summary(session);
        })
    }

    pub fn save_node(&self, conversation_id: &str, node: &ConversationNode) -> AppResult<()> {
        self.update_session(conversation_id, |session| {
            let mut found = false;
            for existing in session.nodes.iter_mut() {
                if existing.id == node.id {
                    *existing = node.clone();
                    found = true;
                    break;
                }
            }
            if !found {
                session.nodes.push(node.clone());
            }
            let now = now_millis();
            session.summary.updated_at = now;
            session.summary.last_message_at = now;
            refresh_summary(session);
        })
    }

    /// 流式过程中节流写入已生成内容；节点已结束时静默忽略。
    #[allow(clippy::too_many_arguments)]
    pub fn update_streaming_node_content(
        &self,
        conversation_id: &str,
        node_id: &str,
        content: &str,
        reasoning_content: &str,
        blocks: &[MessageBlock],
        process_items: &[SummaryItem],
    ) -> AppResult<()> {
        self.update_session(conversation_id, |session| {
            if let Some(node) = session.nodes.iter_mut().find(|node| node.id == node_id)
                && node.status == NodeStatus::Streaming
            {
                node.content = content.to_string();
                node.reasoning_content = reasoning_content.to_string();
                node.blocks = blocks.to_vec();
                node.process_items = process_items.to_vec();
                node.updated_at = now_millis();
                refresh_summary(session);
            }
        })
    }

    pub fn set_active_node(
        &self,
        conversation_id: &str,
        active_node_id: Option<&str>,
    ) -> AppResult<()> {
        self.update_session(conversation_id, |session| {
            session.active_node_id = active_node_id.map(str::to_string);
            session.summary.updated_at = now_millis();
        })
    }

    /// 首条消息派生标题：仅标题来源仍为 `derived` 时写入。
    pub fn set_derived_title_if_derived(
        &self,
        conversation_id: &str,
        title: &str,
    ) -> AppResult<bool> {
        let mut sessions = self.lock()?;
        let Some(session) = sessions.get_mut(conversation_id) else {
            return Ok(false);
        };
        if session.title_source != TitleSource::Derived {
            return Ok(false);
        }
        session.summary.title = title.to_string();
        session.summary.updated_at = now_millis();
        Ok(true)
    }

    /// 后台自动话题命名结果：仅 `derived` 可覆盖为 `generated`；用户手动改名后静默跳过。
    pub fn apply_generated_title(&self, conversation_id: &str, title: &str) -> AppResult<bool> {
        let mut sessions = self.lock()?;
        let Some(session) = sessions.get_mut(conversation_id) else {
            return Ok(false);
        };
        if session.title_source != TitleSource::Derived {
            return Ok(false);
        }
        session.summary.title = title.to_string();
        session.title_source = TitleSource::Generated;
        session.summary.updated_at = now_millis();
        Ok(true)
    }

    /// 读取标题来源；会话不存在返回 `None`。
    pub fn title_source(&self, conversation_id: &str) -> AppResult<Option<TitleSource>> {
        Ok(self
            .lock()?
            .get(conversation_id)
            .map(|session| session.title_source))
    }

    fn update_session(
        &self,
        conversation_id: &str,
        action: impl FnOnce(&mut TempConversation),
    ) -> AppResult<()> {
        let mut sessions = self.lock()?;
        let session = sessions
            .get_mut(conversation_id)
            .ok_or_else(|| AppError::NotFound(format!("临时会话 {conversation_id} 不存在")))?;
        action(session);
        Ok(())
    }

    fn lock(&self) -> AppResult<MutexGuard<'_, HashMap<String, TempConversation>>> {
        self.sessions
            .lock()
            .map_err(|_| AppError::Internal("临时会话表锁已中毒".into()))
    }
}

pub fn to_snapshot(session: &TempConversation) -> ConversationSnapshot {
    ConversationSnapshot {
        conversation: session.summary.clone(),
        nodes: session.nodes.clone(),
        active_node_id: session.active_node_id.clone(),
        pending_approval: None,
        active_request_id: None,
    }
}

fn refresh_summary(session: &mut TempConversation) {
    let latest = session
        .nodes
        .iter()
        .filter(|node| !node.content.is_empty())
        .max_by_key(|node| (node.updated_at, node.seq));
    session.summary.preview = latest
        .map(|node| shorten_preview(&node.content))
        .unwrap_or_default();
    session.summary.has_messages = !session.nodes.is_empty();
}
