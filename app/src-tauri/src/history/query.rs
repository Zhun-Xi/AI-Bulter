//! 全历史轮次键集分页查询。
//!
//! 排序键固定为 `(sort_at ASC, user_node_id ASC)`；正文/附件/工具/过程全部
//! 从 `conversation_nodes` 读取，标题从 `conversations` 实时读取。

use std::collections::{HashMap, HashSet};

use rusqlite::Connection;

use crate::error::{AppError, AppResult};
use crate::session::session_registry::SessionRegistry;
use crate::store::history_index_store::{self, HistoryRoundLink};
use crate::store::models::{
    ChatRole, ConversationNode, HistoryCursor, HistoryPage, HistoryRound, ListHistoryRoundsParams,
};
use crate::store::{conversation_store, node_store};

use super::index::build_active_path;

pub const DEFAULT_HISTORY_LIMIT: usize = 30;
pub const MAX_HISTORY_LIMIT: usize = 100;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Direction {
    Older,
    Newer,
}

fn parse_direction(raw: &str) -> AppResult<Direction> {
    match raw.trim() {
        "older" => Ok(Direction::Older),
        "newer" => Ok(Direction::Newer),
        other => Err(AppError::InvalidInput(format!(
            "direction 必须为 older 或 newer: {other}"
        ))),
    }
}

fn resolve_limit(limit: Option<i64>) -> AppResult<usize> {
    match limit {
        None => Ok(DEFAULT_HISTORY_LIMIT),
        Some(value) if value < 1 => Err(AppError::InvalidInput("limit 必须为正整数".into())),
        Some(value) => Ok(usize::try_from(value)
            .unwrap_or(MAX_HISTORY_LIMIT)
            .min(MAX_HISTORY_LIMIT)),
    }
}

/// 键集分页查询历史轮次。
///
/// - `older + cursor = None`：最新一页（倒序取 `limit` 再翻转升序）；
/// - `older + cursor`：严格更早的一页，升序返回；
/// - `newer + cursor`：严格更新的一页，升序返回。
pub fn list_history_rounds(
    conn: &Connection,
    params: &ListHistoryRoundsParams,
) -> AppResult<HistoryPage> {
    let direction = parse_direction(&params.direction)?;
    let limit = resolve_limit(params.limit)?;
    let cursor = params.cursor.as_ref();

    let (links, paged_more) = match direction {
        Direction::Older => {
            let mut rows = history_index_store::list_links_older_than(conn, cursor, limit + 1)?;
            let more = rows.len() > limit;
            if more {
                rows.truncate(limit);
            }
            rows.reverse();
            (rows, more)
        }
        Direction::Newer => {
            let Some(cursor) = cursor else {
                return Err(AppError::InvalidInput("newer 分页需要提供 cursor".into()));
            };
            let mut rows = history_index_store::list_links_newer_than(conn, cursor, limit + 1)?;
            let more = rows.len() > limit;
            if more {
                rows.truncate(limit);
            }
            (rows, more)
        }
    };

    let rounds = build_rounds(conn, &links)?;
    let older_cursor = rounds.first().map(|round| HistoryCursor {
        sort_at: round.sort_at,
        user_node_id: round.user_node_id.clone(),
    });
    let newer_cursor = rounds.last().map(|round| HistoryCursor {
        sort_at: round.sort_at,
        user_node_id: round.user_node_id.clone(),
    });

    let has_more_older = match direction {
        Direction::Older => paged_more,
        Direction::Newer => {
            let key = older_cursor.clone().or_else(|| cursor.cloned());
            match key {
                Some(key) => history_index_store::has_links_older_than(conn, &key)?,
                None => false,
            }
        }
    };
    let has_more_newer = match direction {
        Direction::Older => {
            let key = newer_cursor.clone().or_else(|| cursor.cloned());
            match key {
                Some(key) => history_index_store::has_links_newer_than(conn, &key)?,
                None => false,
            }
        }
        Direction::Newer => paged_more,
    };

    Ok(HistoryPage {
        rounds,
        has_more_older,
        has_more_newer,
        older_cursor,
        newer_cursor,
    })
}

fn build_rounds(conn: &Connection, links: &[HistoryRoundLink]) -> AppResult<Vec<HistoryRound>> {
    if links.is_empty() {
        return Ok(Vec::new());
    }
    let mut conversation_ids: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    for link in links {
        if seen.insert(link.conversation_id.clone()) {
            conversation_ids.push(link.conversation_id.clone());
        }
    }

    let headers = conversation_store::find_conversation_headers(conn, &conversation_ids)?;
    let mut nodes_by_conversation =
        node_store::list_nodes_by_conversations(conn, &conversation_ids)?;
    let mut paths: HashMap<String, Vec<ConversationNode>> = HashMap::new();
    for conversation_id in &conversation_ids {
        let Some(header) = headers.get(conversation_id) else {
            continue;
        };
        let nodes = nodes_by_conversation
            .remove(conversation_id)
            .unwrap_or_default();
        paths.insert(
            conversation_id.clone(),
            build_active_path(&nodes, header.active_node_id.as_deref()),
        );
    }

    let mut rounds = Vec::with_capacity(links.len());
    for link in links {
        if SessionRegistry::is_temp_id(&link.conversation_id) {
            tracing::warn!(
                conversation_id = %link.conversation_id,
                user_node_id = %link.user_node_id,
                "历史链接指向临时会话，跳过"
            );
            continue;
        }
        let Some(header) = headers.get(&link.conversation_id) else {
            tracing::warn!(
                conversation_id = %link.conversation_id,
                user_node_id = %link.user_node_id,
                "历史链接对应会话不存在，跳过"
            );
            continue;
        };
        let Some(path) = paths.get(&link.conversation_id) else {
            continue;
        };
        let Some(user_index) = path
            .iter()
            .position(|node| node.id == link.user_node_id && node.role == ChatRole::User)
        else {
            tracing::warn!(
                conversation_id = %link.conversation_id,
                user_node_id = %link.user_node_id,
                "历史链接不在会话活跃路径上，跳过"
            );
            continue;
        };
        let mut round_nodes = Vec::new();
        for (offset, node) in path[user_index..].iter().enumerate() {
            if offset > 0 && node.role == ChatRole::User {
                break;
            }
            round_nodes.push(node.clone());
        }
        rounds.push(HistoryRound {
            user_node_id: link.user_node_id.clone(),
            conversation_id: link.conversation_id.clone(),
            title: header.title.clone(),
            sort_at: link.sort_at,
            nodes: round_nodes,
        });
    }
    Ok(rounds)
}
