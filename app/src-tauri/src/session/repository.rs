//! 会话树的数据访问抽象。
//!
//! 树操作（追加、编辑复制、重新生成、删除、上下文回溯）只写一遍，
//! 持久化与临时会话各自实现本 trait，从而共用同一套语义。

use crate::error::AppResult;
use crate::store::db::Database;
use crate::store::models::{
    ConversationNode, ConversationSnapshot, ConversationSummary, MessageBlock, SummaryItem,
};
use crate::store::{conversation_store, node_store};

use super::temp_session_store::{TempSessionStore, to_snapshot};

pub trait ConversationRepo: Send + Sync {
    fn load_summary(&self, conversation_id: &str) -> AppResult<ConversationSummary>;
    fn load_nodes(&self, conversation_id: &str) -> AppResult<Vec<ConversationNode>>;
    fn get_active_node_id(&self, conversation_id: &str) -> AppResult<Option<String>>;

    /// 在一个事务内插入节点并设置活跃节点，同时刷新会话时间。
    fn persist_nodes_and_active(
        &self,
        conversation_id: &str,
        nodes: &[ConversationNode],
        active_node_id: Option<&str>,
    ) -> AppResult<()>;

    /// 在一个事务内删除节点并设置活跃节点。
    fn remove_nodes_and_set_active(
        &self,
        conversation_id: &str,
        node_ids: &[String],
        active_node_id: Option<&str>,
    ) -> AppResult<()>;

    /// 只切换活跃节点，不修改节点内容。
    fn set_active_node(&self, conversation_id: &str, active_node_id: Option<&str>)
    -> AppResult<()>;

    /// 流式结束后一次性回写节点内容与状态。
    fn save_node(&self, conversation_id: &str, node: &ConversationNode) -> AppResult<()>;

    /// 流式过程中节流写入已生成内容；不改变节点状态，节点已结束时静默忽略。
    #[allow(clippy::too_many_arguments)]
    fn update_streaming_node_content(
        &self,
        conversation_id: &str,
        node_id: &str,
        content: &str,
        reasoning_content: &str,
        blocks: &[MessageBlock],
        process_items: &[SummaryItem],
    ) -> AppResult<()>;

    /// 首条消息派生标题：仅标题来源仍为 `derived` 时写入。
    fn update_derived_title(&self, conversation_id: &str, title: &str) -> AppResult<bool>;

    fn load_snapshot(&self, conversation_id: &str) -> AppResult<ConversationSnapshot> {
        Ok(ConversationSnapshot {
            conversation: self.load_summary(conversation_id)?,
            nodes: self.load_nodes(conversation_id)?,
            active_node_id: self.get_active_node_id(conversation_id)?,
            pending_approval: None,
            active_request_id: None,
        })
    }
}

pub struct SqliteConversationRepo<'a> {
    db: &'a Database,
}

impl<'a> SqliteConversationRepo<'a> {
    pub fn new(db: &'a Database) -> Self {
        Self { db }
    }
}

impl ConversationRepo for SqliteConversationRepo<'_> {
    fn load_summary(&self, conversation_id: &str) -> AppResult<ConversationSummary> {
        self.db.with_conn(|conn| {
            conversation_store::find_conversation_summary(conn, conversation_id)?.ok_or_else(|| {
                crate::error::AppError::NotFound(format!("会话 {conversation_id} 不存在"))
            })
        })
    }

    fn load_nodes(&self, conversation_id: &str) -> AppResult<Vec<ConversationNode>> {
        self.db
            .with_conn(|conn| node_store::list_nodes_of_conversation(conn, conversation_id))
    }

    fn get_active_node_id(&self, conversation_id: &str) -> AppResult<Option<String>> {
        self.db
            .with_conn(|conn| node_store::get_active_node_id_of_conversation(conn, conversation_id))
    }

    fn persist_nodes_and_active(
        &self,
        conversation_id: &str,
        nodes: &[ConversationNode],
        active_node_id: Option<&str>,
    ) -> AppResult<()> {
        self.db.with_conn(|conn| {
            let tx = conn.transaction()?;
            node_store::insert_nodes_in_tx(&tx, conversation_id, nodes)?;
            node_store::set_active_node_id_in_tx(&tx, conversation_id, active_node_id)?;
            conversation_store::touch_conversation_in_tx(&tx, conversation_id)?;
            crate::history::index::reconcile_conversation(&tx, conversation_id)?;
            tx.commit()?;
            Ok(())
        })
    }

    fn remove_nodes_and_set_active(
        &self,
        conversation_id: &str,
        node_ids: &[String],
        active_node_id: Option<&str>,
    ) -> AppResult<()> {
        self.db.with_conn(|conn| {
            let tx = conn.transaction()?;
            node_store::delete_node_ids_in_tx(&tx, conversation_id, node_ids)?;
            node_store::set_active_node_id_in_tx(&tx, conversation_id, active_node_id)?;
            conversation_store::touch_conversation_in_tx(&tx, conversation_id)?;
            crate::history::index::reconcile_conversation(&tx, conversation_id)?;
            tx.commit()?;
            Ok(())
        })
    }

    fn set_active_node(
        &self,
        conversation_id: &str,
        active_node_id: Option<&str>,
    ) -> AppResult<()> {
        self.db.with_conn(|conn| {
            let tx = conn.transaction()?;
            node_store::set_active_node_id_in_tx(&tx, conversation_id, active_node_id)?;
            conversation_store::touch_conversation_updated_at_in_tx(&tx, conversation_id)?;
            crate::history::index::reconcile_conversation(&tx, conversation_id)?;
            tx.commit()?;
            Ok(())
        })
    }

    fn save_node(&self, conversation_id: &str, node: &ConversationNode) -> AppResult<()> {
        self.db.with_conn(|conn| {
            let tx = conn.transaction()?;
            let current =
                node_store::find_node_by_id(&tx, conversation_id, &node.id)?.ok_or_else(|| {
                    crate::error::AppError::NotFound(format!("节点 {} 不存在", node.id))
                })?;
            super::node_status::ensure_transition(Some(current.status), node.status)?;
            node_store::update_node_after_stream(&tx, node)?;
            conversation_store::touch_conversation_in_tx(&tx, conversation_id)?;
            tx.commit()?;
            Ok(())
        })
    }

    fn update_streaming_node_content(
        &self,
        conversation_id: &str,
        node_id: &str,
        content: &str,
        reasoning_content: &str,
        blocks: &[MessageBlock],
        process_items: &[SummaryItem],
    ) -> AppResult<()> {
        self.db.with_conn(|conn| {
            node_store::update_streaming_node_content(
                conn,
                conversation_id,
                node_id,
                content,
                reasoning_content,
                blocks,
                process_items,
            )
        })
    }

    fn update_derived_title(&self, conversation_id: &str, title: &str) -> AppResult<bool> {
        self.db.with_conn(|conn| {
            conversation_store::set_derived_title_in_db(conn, conversation_id, title)
        })
    }
}

pub struct TempConversationRepo<'a> {
    store: &'a TempSessionStore,
}

impl<'a> TempConversationRepo<'a> {
    pub fn new(store: &'a TempSessionStore) -> Self {
        Self { store }
    }
}

impl ConversationRepo for TempConversationRepo<'_> {
    fn load_summary(&self, conversation_id: &str) -> AppResult<ConversationSummary> {
        Ok(self.store.find_session(conversation_id)?.summary)
    }

    fn load_nodes(&self, conversation_id: &str) -> AppResult<Vec<ConversationNode>> {
        Ok(self.store.find_session(conversation_id)?.nodes)
    }

    fn get_active_node_id(&self, conversation_id: &str) -> AppResult<Option<String>> {
        Ok(self.store.find_session(conversation_id)?.active_node_id)
    }

    fn persist_nodes_and_active(
        &self,
        conversation_id: &str,
        nodes: &[ConversationNode],
        active_node_id: Option<&str>,
    ) -> AppResult<()> {
        self.store
            .upsert_nodes_and_set_active(conversation_id, nodes, active_node_id)
    }

    fn remove_nodes_and_set_active(
        &self,
        conversation_id: &str,
        node_ids: &[String],
        active_node_id: Option<&str>,
    ) -> AppResult<()> {
        self.store
            .remove_nodes_and_set_active(conversation_id, node_ids, active_node_id)
    }

    fn set_active_node(
        &self,
        conversation_id: &str,
        active_node_id: Option<&str>,
    ) -> AppResult<()> {
        self.store.set_active_node(conversation_id, active_node_id)
    }

    fn save_node(&self, conversation_id: &str, node: &ConversationNode) -> AppResult<()> {
        let current = self
            .store
            .find_session(conversation_id)?
            .nodes
            .into_iter()
            .find(|existing| existing.id == node.id);
        super::node_status::ensure_transition(
            current.map(|existing| existing.status),
            node.status,
        )?;
        self.store.save_node(conversation_id, node)
    }

    fn update_streaming_node_content(
        &self,
        conversation_id: &str,
        node_id: &str,
        content: &str,
        reasoning_content: &str,
        blocks: &[MessageBlock],
        process_items: &[SummaryItem],
    ) -> AppResult<()> {
        self.store.update_streaming_node_content(
            conversation_id,
            node_id,
            content,
            reasoning_content,
            blocks,
            process_items,
        )
    }

    fn update_derived_title(&self, conversation_id: &str, title: &str) -> AppResult<bool> {
        self.store.set_derived_title_if_derived(conversation_id, title)
    }

    fn load_snapshot(&self, conversation_id: &str) -> AppResult<ConversationSnapshot> {
        let session = self.store.find_session(conversation_id)?;
        Ok(to_snapshot(&session))
    }
}
