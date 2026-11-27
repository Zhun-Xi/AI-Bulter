//! 记忆库端到端契约测试。
//!
//! 覆盖「不依赖向量模型」的关键链路：迁移幂等、LIKE 通配符转义、
//! 检索门控、召回块只注入最后一条用户消息。
//! 需要真实向量模型的用例在 `memory_retrieval_calibration.rs`（`#[ignore]`）。

use app_lib::llm::compaction::append_recall_to_latest_user;
use app_lib::llm::provider::ChatMessage;
use app_lib::memory::models::{MemoryCategory, MemorySource, MemoryStatus};
use app_lib::memory::retrieval::{self, RetrievalConfig, RetrievalDoc};
use app_lib::memory::service::{CreateMemoryInput, MemoryListQuery};
use app_lib::memory::{store as memory_store, MemoryService};
use app_lib::store::db::Database;
use app_lib::store::migration;

fn migrated_database() -> Database {
    let database = Database::open_in_memory().expect("内存库打开失败");
    database
        .with_conn(|conn| {
            migration::run_migrations(conn)?;
            Ok(())
        })
        .expect("迁移失败");
    database
}

fn manual_input(content: &str) -> CreateMemoryInput {
    CreateMemoryInput {
        content: content.to_string(),
        category: Some(MemoryCategory::Other),
        source: MemorySource::Manual,
        source_conversation_id: None,
        source_node_id: None,
        source_excerpt: None,
        evidence: None,
    }
}

#[test]
fn migration_chain_reaches_latest_and_is_idempotent() {
    let database = migrated_database();
    database
        .with_conn(|conn| {
            let version: i32 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
            assert_eq!(version, migration::LATEST_SCHEMA_VERSION);

            // 归档/恢复事件已被 CHECK 接受。
            conn.execute(
                "INSERT INTO memory_history \
                 (id, memory_id, event, old_content, new_content, source, created_at) \
                 VALUES ('h-archive', 'm1', 'ARCHIVE', '内容', '内容', 'manual', 1)",
                [],
            )?;
            Ok(())
        })
        .expect("归档事件应被接受");

    // 重复执行不报错、不重复建表。
    database
        .with_conn(|conn| {
            migration::run_migrations(conn)?;
            migration::run_migrations(conn)?;
            Ok(())
        })
        .expect("重复迁移应幂等");
}

#[test]
fn v9_database_upgrades_to_v10_without_losing_history() {
    let database = Database::open_in_memory().expect("内存库打开失败");
    database
        .with_conn(|conn| {
            // 模拟只执行到 0009 的旧库。
            for version in 1..=9 {
                let sql = migration_sql(version);
                conn.execute_batch(sql)?;
                conn.pragma_update(None, "user_version", version)?;
            }
            conn.execute(
                "INSERT INTO memory_history \
                 (id, memory_id, event, old_content, new_content, source, created_at) \
                 VALUES ('h1', 'm1', 'ADD', NULL, '用户对花生过敏', 'manual', 1)",
                [],
            )?;

            migration::run_migrations(conn)?;

            let (event, new_content): (String, String) = conn.query_row(
                "SELECT event, new_content FROM memory_history WHERE id = 'h1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(event, "ADD");
            assert_eq!(new_content, "用户对花生过敏");

            let version: i32 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
            // 跟随常量，新增迁移时本测试不需要再改。
            assert_eq!(version, app_lib::store::migration::LATEST_SCHEMA_VERSION);
            Ok(())
        })
        .expect("v9 库升级失败");
}

/// 与 `store::migration` 内的常量保持一致；这里只需脚本内容，不需要重复注册。
fn migration_sql(version: i32) -> &'static str {
    match version {
        1 => include_str!("../migrations/0001_init.sql"),
        2 => include_str!("../migrations/0002_add_node_status_check.sql"),
        3 => include_str!("../migrations/0003_agent_core.sql"),
        4 => include_str!("../migrations/0004_folders_and_attachments.sql"),
        5 => include_str!("../migrations/0005_reasoning_and_extra_params.sql"),
        6 => include_str!("../migrations/0006_node_reasoning_content.sql"),
        7 => include_str!("../migrations/0007_model_config_models.sql"),
        8 => include_str!("../migrations/0008_model_settings.sql"),
        9 => include_str!("../migrations/0009_memory.sql"),
        10 => include_str!("../migrations/0010_memory_history_events.sql"),
        11 => include_str!("../migrations/0011_api_format.sql"),
        other => panic!("未定义的迁移版本 {other}"),
    }
}

#[tokio::test]
async fn list_query_treats_like_wildcards_literally() {
    let database = migrated_database();
    let temp = tempfile::tempdir().expect("临时目录创建失败");
    let service = MemoryService::new(temp.path().to_path_buf());
    // 只写库不向量化：这里直接插入行，避免依赖向量模型。
    insert_row_without_embedding(&database, "m1", "进度 100% 完成");
    insert_row_without_embedding(&database, "m2", "进度 1000 完成");

    let matched = service
        .list(
            &database,
            MemoryListQuery {
                query: Some("100%".to_string()),
                category: None,
                source: None,
                status: None,
                time_range: None,
                limit: 20,
                offset: 0,
            },
        )
        .expect("列表应成功");
    assert_eq!(matched.total, 1, "`%` 必须按字面量匹配");
    assert_eq!(matched.items[0].content, "进度 100% 完成");

    let underscore = service
        .list(
            &database,
            MemoryListQuery {
                query: Some("进_度".to_string()),
                category: None,
                source: None,
                status: None,
                time_range: None,
                limit: 20,
                offset: 0,
            },
        )
        .expect("列表应成功");
    assert_eq!(underscore.total, 0, "`_` 必须按字面量匹配");
}

/// 直接写 `memories` 行，绕过向量化，用于纯 SQL 语义测试。
fn insert_row_without_embedding(database: &Database, id: &str, content: &str) {
    database
        .with_conn(|conn| {
            conn.execute(
                "INSERT INTO memories \
                 (id, content, category, source, status, hash, embedding, embedding_model, \
                  embedding_dim, metadata_json, created_at, updated_at) \
                 VALUES (?1, ?2, 'other', 'manual', 'active', ?3, ?4, 'test-model', 2, '{}', 1, 1)",
                rusqlite::params![id, content, format!("hash-{id}"), vec![0_u8; 8]],
            )?;
            Ok(())
        })
        .expect("写入记忆行失败");
}

#[test]
fn retrieval_gate_rejects_unrelated_corpus() {
    // 四条候选共享 0.9 的公共分量（模拟 e5 各向异性），个体偏移两两抵消。
    let docs = vec![
        doc(0, &[1.0, 0.0, 0.0, 0.0], "用户每周三打羽毛球"),
        doc(1, &[0.0, 1.0, 0.0, 0.0], "用户喜欢安静咖啡馆"),
        doc(2, &[0.0, 0.0, 1.0, 0.0], "用户对花生过敏"),
        doc(3, &[-1.0, -1.0, -1.0, 0.0], "用户住在杭州"),
    ];
    // 与所有个体偏移正交的查询：中心化后语义分接近 0。
    let query = anisotropic(0.9, &[0.0, 0.0, 0.0, 1.0]);
    let result = retrieval::rank(&query, "量子纠缠与超导能隙", &docs, &RetrievalConfig::default(), 5);
    assert!(
        result.hits.is_empty(),
        "无关查询必须返回空，而不是凑满 top_k：{result:?}"
    );
}

#[test]
fn retrieval_gate_keeps_relevant_memory_first() {
    let docs = vec![
        doc(0, &[1.0, 0.0, 0.0, 0.0], "用户每周三打羽毛球"),
        doc(1, &[0.0, 1.0, 0.0, 0.0], "用户喜欢安静咖啡馆"),
        doc(2, &[0.0, 0.0, 1.0, 0.0], "用户对花生过敏，外出就餐要避开花生"),
        doc(3, &[-1.0, -1.0, -0.3, 0.0], "用户住在杭州"),
    ];
    let query = anisotropic(0.9, &[0.0, 0.0, 0.95, 0.0]);
    let result = retrieval::rank(&query, "点餐要注意什么", &docs, &RetrievalConfig::default(), 5);
    assert_eq!(
        result.hits.first().map(|hit| hit.index),
        Some(2),
        "花生过敏记忆应排第一"
    );
    assert!(
        result.hits.len() < docs.len(),
        "明显无关的候选应被相对门控过滤：{result:?}"
    );
}

fn doc(index: usize, delta: &[f32], content: &str) -> RetrievalDoc {
    RetrievalDoc {
        index,
        embedding: anisotropic(0.9, delta),
        content: content.to_string(),
    }
}

/// 「公共分量 + 个体偏移」，复现 e5 各向异性导致的高基线。
fn anisotropic(common: f32, delta: &[f32]) -> Vec<f32> {
    let mut values = vec![common; delta.len()];
    for (slot, value) in values.iter_mut().zip(delta.iter()) {
        *slot += value;
    }
    values
}

#[test]
fn recall_block_is_appended_only_to_latest_user_message() {
    let mut messages = vec![
        message("system", "系统提示词"),
        message("user", "第一条用户消息"),
        message("assistant", "第一条回答"),
        message("user", "最新用户消息"),
    ];

    let appended = append_recall_to_latest_user(&mut messages, Some("【相关长期记忆】\n- 用户对花生过敏"));
    assert!(appended);

    assert_eq!(messages[0].content.as_deref(), Some("系统提示词"));
    assert_eq!(messages[1].content.as_deref(), Some("第一条用户消息"));
    assert_eq!(messages[2].content.as_deref(), Some("第一条回答"));
    let latest = messages[3].content.as_deref().expect("应有内容");
    assert!(latest.starts_with("最新用户消息"));
    assert!(latest.contains("【相关长期记忆】"));
    // 系统提示词不得被写入任何具体记忆内容。
    assert!(!messages[0]
        .content
        .as_deref()
        .expect("系统提示词")
        .contains("花生"));
}

#[test]
fn empty_or_missing_recall_block_leaves_messages_untouched() {
    let mut messages = vec![message("system", "系统提示词"), message("user", "最新用户消息")];
    let before = messages.clone();

    assert!(!append_recall_to_latest_user(&mut messages, None));
    assert!(!append_recall_to_latest_user(&mut messages, Some("   ")));
    assert_eq!(messages, before);
}

fn message(role: &str, content: &str) -> ChatMessage {
    let role = match role {
        "system" => app_lib::store::models::ChatRole::System,
        "assistant" => app_lib::store::models::ChatRole::Assistant,
        _ => app_lib::store::models::ChatRole::User,
    };
    ChatMessage {
        role,
        content: Some(content.to_string()),
        media: Vec::new(),
        tool_calls: None,
        tool_call_id: None,
    }
}

/// 归档记忆默认不参与语义检索，但可用 `status=Archived` 精确筛出。
#[test]
fn store_search_rows_respect_archive_visibility() {
    let database = migrated_database();
    insert_row_without_embedding(&database, "m1", "用户对花生过敏");
    database
        .with_conn(|conn| {
            conn.execute("UPDATE memories SET status = 'archived' WHERE id = 'm1'", [])?;
            Ok(())
        })
        .expect("归档失败");

    let active_only = database
        .with_conn(|conn| memory_store::list_memory_rows_for_search(conn, false))
        .expect("查询失败");
    assert!(active_only.is_empty());

    let with_archived = database
        .with_conn(|conn| memory_store::list_memory_rows_for_search(conn, true))
        .expect("查询失败");
    assert_eq!(with_archived.len(), 1);
    assert_eq!(with_archived[0].status, MemoryStatus::Archived.as_str());
}
