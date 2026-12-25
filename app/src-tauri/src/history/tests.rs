use rusqlite::params;

use crate::error::{AppError, AppResult};
use crate::history::index::{
    HISTORY_INDEX_VERSION_KEY, ensure_bootstrapped, reconcile_conversation,
};
use crate::history::query::list_history_rounds;
use crate::session::conversation_tree;
use crate::session::conversion;
use crate::session::repository::{
    ConversationRepo, SqliteConversationRepo, TempConversationRepo,
};
use crate::session::temp_session_store::TempSessionStore;
use crate::store::conversation_maintenance;
use crate::store::db::Database;
use crate::store::history_index_store::{self, HistoryRoundLink};
use crate::store::migration;
use crate::store::models::{
    ChatRole, ConversationNode, HistoryCursor, HistoryPage, ListHistoryRoundsParams, NodeOrigin,
    NodeStatus,
};
use crate::store::{conversation_store, node_store, settings_store};

fn setup() -> Database {
    let db = Database::open_in_memory().expect("内存库打开失败");
    db.with_conn(|conn| -> AppResult<()> {
        migration::run_migrations(conn)?;
        Ok(())
    })
    .expect("迁移失败");
    db
}

fn node(
    conversation_id: &str,
    id: &str,
    parent_id: Option<&str>,
    role: ChatRole,
    content: &str,
    created_at: i64,
    seq: i64,
) -> ConversationNode {
    ConversationNode {
        id: id.to_string(),
        conversation_id: conversation_id.to_string(),
        parent_id: parent_id.map(str::to_string),
        role,
        content: content.to_string(),
        reasoning_content: String::new(),
        status: NodeStatus::Complete,
        origin: NodeOrigin::Generated,
        copied_from_node_id: None,
        tool_calls: Vec::new(),
        blocks: Vec::new(),
        process_items: Vec::new(),
        attachments: Vec::new(),
        error_message: None,
        generation_meta: serde_json::json!({}),
        created_at,
        updated_at: created_at,
        seq,
    }
}

fn insert_conversation(db: &Database, id: &str, title: &str, active_node_id: Option<&str>) {
    db.with_conn(|conn| -> AppResult<()> {
        conn.execute(
            "INSERT INTO conversations \
                (id, title, is_pinned, active_node_id, created_at, updated_at, last_message_at) \
             VALUES (?1, ?2, 0, ?3, 1, 1, 1)",
            params![id, title, active_node_id],
        )?;
        Ok(())
    })
    .expect("插入会话失败");
}

fn insert_nodes(db: &Database, conversation_id: &str, nodes: &[ConversationNode]) {
    db.with_conn(|conn| -> AppResult<()> {
        let tx = conn.transaction()?;
        node_store::insert_nodes_in_tx(&tx, conversation_id, nodes)?;
        tx.commit()?;
        Ok(())
    })
    .expect("插入节点失败");
}

/// 构造一条线性活跃路径：每轮 user -> assistant，assistant 时间戳为 user + 1。
fn seed_linear_conversation(
    db: &Database,
    conversation_id: &str,
    title: &str,
    rounds: &[(&str, &str, i64)],
) {
    let mut nodes = Vec::new();
    let mut parent: Option<String> = None;
    for (user_id, assistant_id, user_created_at) in rounds {
        let user = node(
            conversation_id,
            user_id,
            parent.as_deref(),
            ChatRole::User,
            &format!("content-{user_id}"),
            *user_created_at,
            1,
        );
        let assistant = node(
            conversation_id,
            assistant_id,
            Some(user_id),
            ChatRole::Assistant,
            &format!("reply-{assistant_id}"),
            *user_created_at + 1,
            1,
        );
        nodes.push(user);
        nodes.push(assistant);
        parent = Some((*assistant_id).to_string());
    }
    insert_conversation(db, conversation_id, title, parent.as_deref());
    insert_nodes(db, conversation_id, &nodes);
}

fn links(db: &Database) -> Vec<(String, String, i64)> {
    db.with_conn(|conn| history_index_store::list_all_links(conn))
        .expect("读取链接失败")
        .into_iter()
        .map(|link| (link.user_node_id, link.conversation_id, link.sort_at))
        .collect()
}

fn setting(db: &Database, key: &str) -> Option<String> {
    db.with_conn(|conn| settings_store::get_setting(conn, key))
        .expect("读取设置失败")
}

fn bootstrap(db: &Database) -> bool {
    db.with_conn(|conn| ensure_bootstrapped(conn))
        .expect("回填失败")
}

fn query(
    db: &Database,
    direction: &str,
    cursor: Option<HistoryCursor>,
    limit: Option<i64>,
) -> AppResult<HistoryPage> {
    db.with_conn(|conn| {
        list_history_rounds(
            conn,
            &ListHistoryRoundsParams {
                cursor,
                direction: direction.to_string(),
                limit,
            },
        )
    })
}

fn complete_node(
    repo: &SqliteConversationRepo<'_>,
    conversation_id: &str,
    node: &ConversationNode,
) {
    let mut completed = node.clone();
    completed.status = NodeStatus::Complete;
    completed.updated_at = node.updated_at + 1;
    repo.save_node(conversation_id, &completed)
        .expect("完成节点失败");
}

#[test]
fn bootstrap_backfills_active_path_and_skips_rebuild_when_current() {
    let db = setup();
    // c1 活跃路径 u1 -> a1 -> u2 -> a2；u3 -> a3 是挂在 a1 下的非活跃分支。
    insert_conversation(&db, "c1", "会话一", Some("a2"));
    insert_nodes(
        &db,
        "c1",
        &[
            node("c1", "u1", None, ChatRole::User, "u1", 100, 1),
            node("c1", "a1", Some("u1"), ChatRole::Assistant, "a1", 101, 1),
            node("c1", "u2", Some("a1"), ChatRole::User, "u2", 200, 1),
            node("c1", "a2", Some("u2"), ChatRole::Assistant, "a2", 201, 1),
            node("c1", "u3", Some("a1"), ChatRole::User, "u3", 150, 2),
            node("c1", "a3", Some("u3"), ChatRole::Assistant, "a3", 151, 1),
        ],
    );
    insert_conversation(&db, "c2", "会话二", Some("a4"));
    insert_nodes(
        &db,
        "c2",
        &[
            node("c2", "u4", None, ChatRole::User, "u4", 120, 1),
            node("c2", "a4", Some("u4"), ChatRole::Assistant, "a4", 121, 1),
        ],
    );

    assert!(bootstrap(&db));
    assert_eq!(
        links(&db),
        vec![
            ("u1".to_string(), "c1".to_string(), 100),
            ("u4".to_string(), "c2".to_string(), 120),
            ("u2".to_string(), "c1".to_string(), 200),
        ]
    );
    assert_eq!(
        setting(&db, HISTORY_INDEX_VERSION_KEY).as_deref(),
        Some("1")
    );

    // 重复启动：版本已是 1，不做全量扫描/重排。
    assert!(!bootstrap(&db));
    // 绕过 reconcile 直接插入新会话，再次启动不应把它补进来。
    insert_conversation(&db, "c3", "会话三", Some("u5"));
    insert_nodes(
        &db,
        "c3",
        &[node("c3", "u5", None, ChatRole::User, "u5", 300, 1)],
    );
    assert!(!bootstrap(&db));
    assert_eq!(links(&db).len(), 3);
}

#[test]
fn bootstrap_rebuilds_when_version_changes() {
    let db = setup();
    seed_linear_conversation(&db, "c1", "会话", &[("u1", "a1", 100), ("u2", "a2", 200)]);
    assert!(bootstrap(&db));
    assert_eq!(links(&db).len(), 2);

    // 模拟版本提升：清空链接并改版本，启动应重建。
    db.with_conn(|conn| -> AppResult<()> {
        history_index_store::delete_all_links(conn)?;
        settings_store::set_setting(conn, HISTORY_INDEX_VERSION_KEY, "0")?;
        Ok(())
    })
    .unwrap();
    assert!(bootstrap(&db));
    assert_eq!(links(&db).len(), 2);
    assert_eq!(
        setting(&db, HISTORY_INDEX_VERSION_KEY).as_deref(),
        Some("1")
    );
}

#[test]
fn query_orders_across_conversations_with_tie_break_and_round_nodes() {
    let db = setup();
    // c1：u-b(100) -> a1(101) -> u2(200) -> a2(201)
    insert_conversation(&db, "c1", "会话一", Some("a2"));
    insert_nodes(
        &db,
        "c1",
        &[
            node("c1", "u-b", None, ChatRole::User, "问一", 100, 1),
            node("c1", "a1", Some("u-b"), ChatRole::Assistant, "答一", 101, 1),
            node("c1", "u2", Some("a1"), ChatRole::User, "问二", 200, 1),
            node("c1", "a2", Some("u2"), ChatRole::Assistant, "答二", 201, 1),
        ],
    );
    // c2：u-a(100) -> a3(101) -> u4(150) -> a4(151)
    insert_conversation(&db, "c2", "会话二", Some("a4"));
    insert_nodes(
        &db,
        "c2",
        &[
            node("c2", "u-a", None, ChatRole::User, "问三", 100, 1),
            node("c2", "a3", Some("u-a"), ChatRole::Assistant, "答三", 101, 1),
            node("c2", "u4", Some("a3"), ChatRole::User, "问四", 150, 1),
            node("c2", "a4", Some("u4"), ChatRole::Assistant, "答四", 151, 1),
        ],
    );
    assert!(bootstrap(&db));

    let page = query(&db, "older", None, None).expect("查询失败");
    let ids: Vec<&str> = page
        .rounds
        .iter()
        .map(|round| round.user_node_id.as_str())
        .collect();
    // 同毫秒 100 按 user_node_id 升序稳定排序：u-a 在 u-b 前。
    assert_eq!(ids, vec!["u-a", "u-b", "u4", "u2"]);
    assert!(!page.has_more_older);
    assert!(!page.has_more_newer);
    assert_eq!(
        page.older_cursor,
        Some(HistoryCursor {
            sort_at: 100,
            user_node_id: "u-a".into(),
        })
    );
    assert_eq!(
        page.newer_cursor,
        Some(HistoryCursor {
            sort_at: 200,
            user_node_id: "u2".into(),
        })
    );

    let first = &page.rounds[0];
    assert_eq!(first.conversation_id, "c2");
    assert_eq!(first.title, "会话二");
    assert_eq!(first.sort_at, 100);
    let first_nodes: Vec<&str> = first.nodes.iter().map(|n| n.id.as_str()).collect();
    assert_eq!(first_nodes, vec!["u-a", "a3"]);
    assert_eq!(first.nodes[0].content, "问三");
    assert_eq!(first.nodes[1].content, "答三");

    let second = &page.rounds[1];
    assert_eq!(second.conversation_id, "c1");
    let second_nodes: Vec<&str> = second.nodes.iter().map(|n| n.id.as_str()).collect();
    assert_eq!(second_nodes, vec!["u-b", "a1"]);
}

#[test]
fn temp_sessions_are_excluded_and_conversion_creates_links() {
    let db = setup();
    let store = TempSessionStore::new();
    let snapshot = store.create_session(Some("临时会话")).unwrap();
    let temp_id = snapshot.conversation.id.clone();
    let repo = TempConversationRepo::new(&store);
    let user = conversation_tree::append_message(
        &repo,
        &temp_id,
        ChatRole::User,
        "临时问题",
        NodeStatus::Complete,
    )
    .unwrap();
    let assistant = conversation_tree::append_message(
        &repo,
        &temp_id,
        ChatRole::Assistant,
        "临时回答",
        NodeStatus::Complete,
    )
    .unwrap();
    assert!(links(&db).is_empty());
    assert!(
        query(&db, "older", None, None)
            .unwrap()
            .rounds
            .is_empty()
    );

    // 临时会话 id 即使误调 reconcile 也不进入索引。
    db.with_conn(|conn| reconcile_conversation(conn, &temp_id))
        .unwrap();
    assert!(links(&db).is_empty());

    let temp = store.take_session(&temp_id).expect("取出临时会话失败");
    let new_id = "converted-conv";
    db.with_conn(|conn| -> AppResult<()> {
        let tx = conn.transaction()?;
        conversion::write_temp_conversation_into_db(&tx, &temp, new_id, "转正会话")?;
        tx.commit()?;
        Ok(())
    })
    .unwrap();

    let stored = links(&db);
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].0, user.id);
    assert_eq!(stored[0].1, new_id);
    assert_eq!(stored[0].2, user.created_at);
    assert_ne!(stored[0].0, assistant.id);

    let page = query(&db, "older", None, None).unwrap();
    assert_eq!(page.rounds.len(), 1);
    assert_eq!(page.rounds[0].conversation_id, new_id);
    assert_eq!(page.rounds[0].title, "转正会话");
    let node_ids: Vec<&str> = page.rounds[0]
        .nodes
        .iter()
        .map(|n| n.id.as_str())
        .collect();
    assert_eq!(node_ids, vec![user.id.as_str(), assistant.id.as_str()]);
}

#[test]
fn append_exchange_and_regenerate_keep_links_consistent() {
    let db = setup();
    let conversation = db
        .with_conn(|conn| conversation_store::create_conversation_in_db(conn, "发送会话"))
        .unwrap();
    let cid = conversation.id;
    let repo = SqliteConversationRepo::new(&db);

    let (user1, assistant1, _) =
        conversation_tree::append_exchange(&repo, &cid, "第一问", &[]).unwrap();
    complete_node(&repo, &cid, &assistant1);
    assert_eq!(
        links(&db),
        vec![(user1.id.clone(), cid.clone(), user1.created_at)]
    );

    let (user2, assistant2, _) =
        conversation_tree::append_exchange(&repo, &cid, "第二问", &[]).unwrap();
    complete_node(&repo, &cid, &assistant2);
    let stored = links(&db);
    assert_eq!(stored.len(), 2);
    assert_eq!(stored[0].0, user1.id);
    assert_eq!(stored[1].0, user2.id);

    // 重新生成助手节点：活跃分支切到新兄弟助手，用户链接集合不变。
    let regenerated =
        conversation_tree::regenerate_sibling(&repo, &cid, &assistant2.id).unwrap();
    assert_eq!(regenerated.parent_id.as_deref(), Some(user2.id.as_str()));
    let stored = links(&db);
    assert_eq!(stored.len(), 2);
    assert_eq!(stored[0].0, user1.id);
    assert_eq!(stored[1].0, user2.id);

    let page = query(&db, "older", None, None).unwrap();
    let last = page.rounds.last().unwrap();
    let node_ids: Vec<&str> = last.nodes.iter().map(|n| n.id.as_str()).collect();
    assert_eq!(node_ids, vec![user2.id.as_str(), regenerated.id.as_str()]);
}

#[test]
fn edit_activate_delete_node_and_delete_conversation_keep_links_consistent() {
    let db = setup();
    let conversation = db
        .with_conn(|conn| conversation_store::create_conversation_in_db(conn, "树会话"))
        .unwrap();
    let cid = conversation.id;
    let repo = SqliteConversationRepo::new(&db);

    let u1 = conversation_tree::append_message(
        &repo,
        &cid,
        ChatRole::User,
        "u1",
        NodeStatus::Complete,
    )
    .unwrap();
    let _a1 = conversation_tree::append_message(
        &repo,
        &cid,
        ChatRole::Assistant,
        "a1",
        NodeStatus::Complete,
    )
    .unwrap();
    let u2 = conversation_tree::append_message(
        &repo,
        &cid,
        ChatRole::User,
        "u2",
        NodeStatus::Complete,
    )
    .unwrap();
    let a2 = conversation_tree::append_message(
        &repo,
        &cid,
        ChatRole::Assistant,
        "a2",
        NodeStatus::Complete,
    )
    .unwrap();
    assert_eq!(
        links(&db).iter().map(|l| l.0.clone()).collect::<Vec<_>>(),
        vec![u1.id.clone(), u2.id.clone()]
    );

    // 编辑 u2：复制子树生成新用户节点并切到新分支。
    let edited =
        conversation_tree::edit_node_copy_subtree(&repo, &cid, &u2.id, "u2-改").unwrap();
    let edited_root = edited.active_node_id.clone().unwrap();
    assert_ne!(edited_root, u2.id);
    let stored = links(&db);
    assert_eq!(stored.len(), 2);
    assert_eq!(stored[0].0, u1.id);
    assert_eq!(stored[1].0, edited_root);
    assert!(!stored.iter().any(|l| l.0 == u2.id));

    // 切回旧分支：链接恢复为 u1、u2。
    let old_leaf = conversation_tree::latest_leaf_of_branch(&repo, &cid, &u2.id).unwrap();
    assert_eq!(old_leaf.id, a2.id);
    repo.set_active_node(&cid, Some(&old_leaf.id)).unwrap();
    assert_eq!(
        links(&db).iter().map(|l| l.0.clone()).collect::<Vec<_>>(),
        vec![u1.id.clone(), u2.id.clone()]
    );

    // 删除旧分支 u2 子树：活跃节点回退到 a1，链接只剩 u1。
    conversation_tree::delete_node_subtree(&repo, &cid, &u2.id).unwrap();
    let stored = links(&db);
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].0, u1.id);

    // 删除会话：外键级联清理全部链接。
    db.with_conn(|conn| conversation_store::delete_conversation_in_db(conn, &cid))
        .unwrap();
    assert!(links(&db).is_empty());
    assert!(
        query(&db, "older", None, None)
            .unwrap()
            .rounds
            .is_empty()
    );
}

#[test]
fn new_conversation_with_nodes_indexes_first_round() {
    let db = setup();
    let cid = "new-conv";
    let (user, assistant) = conversation_tree::prepare_exchange(cid, "首条消息", &[]);
    db.with_conn(|conn| {
        conversation_store::create_conversation_with_nodes_in_db(
            conn,
            cid,
            "首条消息",
            &[user.clone(), assistant.clone()],
            Some(&assistant.id),
        )
    })
    .unwrap();
    assert_eq!(
        links(&db),
        vec![(user.id.clone(), cid.to_string(), user.created_at)]
    );
    let page = query(&db, "older", None, None).unwrap();
    assert_eq!(page.rounds.len(), 1);
    assert_eq!(page.rounds[0].user_node_id, user.id);
    assert_eq!(page.rounds[0].nodes.len(), 2);
}

#[test]
fn startup_repair_reconciles_affected_conversation() {
    let db = setup();
    insert_conversation(&db, "c1", "修复会话", Some("ghost"));
    insert_nodes(
        &db,
        "c1",
        &[
            node("c1", "u1", None, ChatRole::User, "u1", 100, 1),
            node("c1", "a1", Some("u1"), ChatRole::Assistant, "a1", 101, 1),
            node("c1", "u2", Some("a1"), ChatRole::User, "u2", 200, 1),
            node("c1", "a2", Some("u2"), ChatRole::Assistant, "a2", 201, 1),
        ],
    );
    // 模拟已完成首次回填后的后续启动：版本已是 1，但活跃节点损坏。
    db.with_conn(|conn| -> AppResult<()> {
        settings_store::set_setting(conn, HISTORY_INDEX_VERSION_KEY, "1")?;
        Ok(())
    })
    .unwrap();
    let report = db
        .with_conn(conversation_maintenance::repair_conversations)
        .unwrap();
    assert_eq!(report.active_node_repairs, 1);
    // 修复后活跃节点回落到最新叶子 a2，索引应重建为 u1、u2。
    assert_eq!(
        links(&db).iter().map(|l| l.0.clone()).collect::<Vec<_>>(),
        vec!["u1".to_string(), "u2".to_string()]
    );
    // 后续启动 ensure_bootstrapped 不重扫。
    assert!(!bootstrap(&db));
}

#[test]
fn pagination_older_and_newer_no_duplicates_or_gaps() {
    let db = setup();
    seed_linear_conversation(
        &db,
        "c1",
        "会话一",
        &[
            ("u1", "a1", 100),
            ("u3", "a3", 300),
            ("u5", "a5", 500),
            ("u7", "a7", 700),
        ],
    );
    seed_linear_conversation(
        &db,
        "c2",
        "会话二",
        &[("u2", "a2", 200), ("u4", "a4", 400), ("u6", "a6", 600)],
    );
    assert!(bootstrap(&db));

    let initial = query(&db, "older", None, Some(3)).unwrap();
    assert_eq!(
        initial.rounds.iter().map(|r| r.sort_at).collect::<Vec<_>>(),
        vec![500, 600, 700]
    );
    assert!(initial.has_more_older);
    assert!(!initial.has_more_newer);
    assert_eq!(
        initial.older_cursor,
        Some(HistoryCursor {
            sort_at: 500,
            user_node_id: "u5".into(),
        })
    );
    assert_eq!(
        initial.newer_cursor,
        Some(HistoryCursor {
            sort_at: 700,
            user_node_id: "u7".into(),
        })
    );

    let page2 = query(&db, "older", initial.older_cursor.clone(), Some(3)).unwrap();
    assert_eq!(
        page2.rounds.iter().map(|r| r.sort_at).collect::<Vec<_>>(),
        vec![200, 300, 400]
    );
    assert!(page2.has_more_older);
    assert!(page2.has_more_newer);
    assert_eq!(
        page2.older_cursor,
        Some(HistoryCursor {
            sort_at: 200,
            user_node_id: "u2".into(),
        })
    );
    assert_eq!(
        page2.newer_cursor,
        Some(HistoryCursor {
            sort_at: 400,
            user_node_id: "u4".into(),
        })
    );

    let page3 = query(&db, "older", page2.older_cursor.clone(), Some(3)).unwrap();
    assert_eq!(
        page3.rounds.iter().map(|r| r.sort_at).collect::<Vec<_>>(),
        vec![100]
    );
    assert!(!page3.has_more_older);
    assert!(page3.has_more_newer);
    assert_eq!(
        page3.older_cursor,
        Some(HistoryCursor {
            sort_at: 100,
            user_node_id: "u1".into(),
        })
    );
    assert_eq!(page3.newer_cursor, page3.older_cursor);

    let page4 = query(&db, "older", page3.older_cursor.clone(), Some(3)).unwrap();
    assert!(page4.rounds.is_empty());
    assert!(!page4.has_more_older);
    assert!(page4.has_more_newer);
    assert!(page4.older_cursor.is_none());
    assert!(page4.newer_cursor.is_none());

    // 合并所有 older 页：无重复无遗漏，升序。
    let mut all: Vec<i64> = Vec::new();
    for page in [&initial, &page2, &page3] {
        all.extend(page.rounds.iter().map(|r| r.sort_at));
    }
    all.sort();
    assert_eq!(all, vec![100, 200, 300, 400, 500, 600, 700]);

    // newer 从 200 开始取 3 条：300、400、500，仍有更多新条目。
    let newer = query(
        &db,
        "newer",
        Some(HistoryCursor {
            sort_at: 200,
            user_node_id: "u2".into(),
        }),
        Some(3),
    )
    .unwrap();
    assert_eq!(
        newer.rounds.iter().map(|r| r.sort_at).collect::<Vec<_>>(),
        vec![300, 400, 500]
    );
    assert!(newer.has_more_newer);
    assert!(newer.has_more_older);
    assert_eq!(
        newer.older_cursor,
        Some(HistoryCursor {
            sort_at: 300,
            user_node_id: "u3".into(),
        })
    );
    assert_eq!(
        newer.newer_cursor,
        Some(HistoryCursor {
            sort_at: 500,
            user_node_id: "u5".into(),
        })
    );

    let newer_tail = query(&db, "newer", newer.newer_cursor.clone(), Some(3)).unwrap();
    assert_eq!(
        newer_tail
            .rounds
            .iter()
            .map(|r| r.sort_at)
            .collect::<Vec<_>>(),
        vec![600, 700]
    );
    assert!(!newer_tail.has_more_newer);
    assert!(newer_tail.has_more_older);

    let newer_none = query(&db, "newer", newer_tail.newer_cursor.clone(), Some(3)).unwrap();
    assert!(newer_none.rounds.is_empty());
    assert!(!newer_none.has_more_newer);
    assert!(newer_none.has_more_older);

    // newer 缺少 cursor 报参数错误。
    assert!(matches!(
        query(&db, "newer", None, Some(3)),
        Err(AppError::InvalidInput(_))
    ));
}

#[test]
fn limit_defaults_and_clamps_and_rejects_invalid() {
    let db = setup();
    let specs: Vec<(String, String, i64)> = (0..105)
        .map(|i| (format!("u{i:03}"), format!("a{i:03}"), 1000 + i as i64))
        .collect();
    let refs: Vec<(&str, &str, i64)> = specs
        .iter()
        .map(|(user, assistant, ts)| (user.as_str(), assistant.as_str(), *ts))
        .collect();
    seed_linear_conversation(&db, "c1", "大量会话", &refs);
    assert!(bootstrap(&db));

    let default_page = query(&db, "older", None, None).unwrap();
    assert_eq!(default_page.rounds.len(), 30);
    assert!(default_page.has_more_older);

    let clamped = query(&db, "older", None, Some(150)).unwrap();
    assert_eq!(clamped.rounds.len(), 100);
    assert!(clamped.has_more_older);

    let exact = query(&db, "older", None, Some(100)).unwrap();
    assert_eq!(exact.rounds.len(), 100);

    let one = query(&db, "older", None, Some(1)).unwrap();
    assert_eq!(one.rounds.len(), 1);
    assert_eq!(one.rounds[0].sort_at, 1000 + 104);

    assert!(matches!(
        query(&db, "older", None, Some(0)),
        Err(AppError::InvalidInput(_))
    ));
    assert!(matches!(
        query(&db, "older", None, Some(-5)),
        Err(AppError::InvalidInput(_))
    ));
    assert!(matches!(
        query(&db, "sideways", None, Some(10)),
        Err(AppError::InvalidInput(_))
    ));
}

#[test]
fn title_reflects_rename_and_invalid_links_are_skipped() {
    let db = setup();
    insert_conversation(&db, "c1", "旧标题", Some("a2"));
    insert_nodes(
        &db,
        "c1",
        &[
            node("c1", "u1", None, ChatRole::User, "u1", 100, 1),
            node("c1", "a1", Some("u1"), ChatRole::Assistant, "a1", 101, 1),
            node("c1", "u2", Some("a1"), ChatRole::User, "u2", 200, 1),
            node("c1", "a2", Some("u2"), ChatRole::Assistant, "a2", 201, 1),
            // 非活跃分支上的用户节点：用于构造失效链接。
            node("c1", "u-old", Some("a1"), ChatRole::User, "旧分支", 150, 2),
        ],
    );
    assert!(bootstrap(&db));
    let page = query(&db, "older", None, None).unwrap();
    assert_eq!(page.rounds.len(), 2);
    assert!(page.rounds.iter().all(|round| round.title == "旧标题"));

    db.with_conn(|conn| conversation_store::rename_conversation_in_db(conn, "c1", "新标题"))
        .unwrap();
    let page = query(&db, "older", None, None).unwrap();
    assert!(page.rounds.iter().all(|round| round.title == "新标题"));

    // 手工插入一条不在活跃路径上的链接（以及一条指向助手节点的链接）。
    db.with_conn(|conn| -> AppResult<()> {
        history_index_store::upsert_link(
            conn,
            &HistoryRoundLink {
                user_node_id: "u-old".into(),
                conversation_id: "c1".into(),
                sort_at: 150,
            },
        )?;
        history_index_store::upsert_link(
            conn,
            &HistoryRoundLink {
                user_node_id: "a1".into(),
                conversation_id: "c1".into(),
                sort_at: 101,
            },
        )?;
        Ok(())
    })
    .unwrap();
    let page = query(&db, "older", None, None).unwrap();
    let ids: Vec<&str> = page
        .rounds
        .iter()
        .map(|round| round.user_node_id.as_str())
        .collect();
    assert_eq!(ids, vec!["u1", "u2"]);
    assert_eq!(page.rounds.len(), 2);
}

#[test]
fn empty_history_returns_empty_page() {
    let db = setup();
    assert!(bootstrap(&db));
    let page = query(&db, "older", None, None).unwrap();
    assert!(page.rounds.is_empty());
    assert!(!page.has_more_older);
    assert!(!page.has_more_newer);
    assert!(page.older_cursor.is_none());
    assert!(page.newer_cursor.is_none());
}
