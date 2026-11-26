//! 真实向量模型上的检索校准测试。
//!
//! 目的：用 `multilingual-e5-small` 的真实分布验证「无关查询返回空、相关查询命中首位」。
//!
//! **标定集来源**：`_qa_evidence_1795669349/06_calibration.json` 的真实复测数据——
//! 66 条候选（10 条语义记忆 + 56 条干扰记忆）、19 条查询。这是唯一能防止
//! 「在 11 条人造候选上偶然通过」的回归网。
//!
//! 运行方式（需要本地已有模型缓存，约 465MB）：
//!
//! ```text
//! FASTEMBED_CACHE_DIR=_acceptance_env/models \
//!   cargo test --test memory_retrieval_calibration -- --ignored --nocapture
//! ```
//!
//! 未设置 `FASTEMBED_CACHE_DIR` 或缓存不完整时测试会打印说明并跳过，
//! 不会联网下载，也不会让普通 `cargo test` 变慢。

use std::path::PathBuf;
use std::sync::Arc;

use app_lib::memory::embedder::{EmbedKind, LocalEmbedder};
use app_lib::memory::models::{MemoryCategory, MemorySource, MemoryStatus};
use app_lib::memory::service::{CreateMemoryInput, MemoryListQuery, UpdateMemoryInput};
use app_lib::memory::MemoryService;
use app_lib::store::db::Database;
use app_lib::store::migration;

/// QA 复测用的 10 条语义记忆（原样取自 `_qa_evidence_1795669349/scripts/seed.expr.js`）。
const SEMANTIC_CORPUS: &[&str] = &[
    "用户对花生严重过敏，点餐必须避开坚果",
    "用户使用 Rust 语言开发 Tauri 桌面应用",
    "用户每周三晚上打羽毛球",
    "用户偏好简洁直接的回答，不要长段落",
    "用户住在杭州，周末常去西湖边散步",
    "用户计划今年学习日语 N2",
    "用户的父亲有高血压，家族需要低盐饮食",
    "用户在公司负责后端服务，主要写 Go",
    "用户喜欢在安静的咖啡馆办公",
    "用户对猫毛过敏，家里不养宠物",
];

/// 干扰记忆的条数：10 + 56 = 66，与 QA 候选集规模一致。
const NOISE_COUNT: usize = 56;

/// 9 条无关查询：全部必须返回 0 条。
///
/// 这些查询与记忆库**不共享任何 CJK 二字组**，因此走 `semantic_only_floor` 分支。
const NEGATIVE_QUERIES: &[&str] = &[
    "今天上海天气如何",
    "量子纠缠与超导能隙",
    "帮我写一段排序算法",
    "推荐一部科幻电影",
    "如何配置 Nginx 反向代理",
    "股票市场今天走势",
    "帮我翻译一段英文合同",
    "怎样练习马拉松配速",
    "世界上最高的山峰",
];

/// 正例：`(查询, 期望命中的关键词片段, 是否预期被门控丢弃)`。
///
/// 「我在学什么外语」是唯一零字面重叠的极弱正例（语义 0.4143 < 0.55 安全阀），
/// 按设计被丢弃 —— 这是「宁可漏召回也不注入无关内容」的有意取舍，
/// 由 AI 主动 `search_memory` 兜底。
const POSITIVE_QUERIES: &[(&str, &str, bool)] = &[
    ("点餐要注意什么", "花生", false),
    ("我对什么食物过敏", "花生", false),
    ("我平时用什么语言写程序", "Rust", false),
    ("我周三晚上有什么安排", "羽毛球", false),
    ("我喜欢什么样的回答风格", "简洁", false),
    ("我不养宠物的原因", "猫", false),
    ("我父亲饮食要注意什么", "低盐", false),
    ("我周末一般去哪里散步", "西湖", false),
    ("我在学什么外语", "日语", true),
    ("我平时写什么后端语言", "Go", false),
];

struct Fixture {
    db: Database,
    service: MemoryService,
    _temp: tempfile::TempDir,
}

fn model_cache_dir() -> Option<PathBuf> {
    let raw = std::env::var_os("FASTEMBED_CACHE_DIR")?;
    let dir = PathBuf::from(raw);
    let model_dir = dir.join("multilingual-e5-small");
    let required = [
        "model.onnx",
        "tokenizer.json",
        "config.json",
        "special_tokens_map.json",
        "tokenizer_config.json",
    ];
    let complete = required
        .iter()
        .all(|name| model_dir.join(name).is_file());
    if complete {
        Some(dir)
    } else {
        None
    }
}

fn manual_input(content: &str, category: MemoryCategory) -> CreateMemoryInput {
    CreateMemoryInput {
        content: content.to_string(),
        category: Some(category),
        source: MemorySource::Manual,
        source_conversation_id: None,
        source_node_id: None,
        source_excerpt: None,
        evidence: None,
    }
}

async fn build_fixture() -> Option<Fixture> {
    let cache_dir = match model_cache_dir() {
        Some(dir) => dir,
        None => {
            println!(
                "跳过：未设置 FASTEMBED_CACHE_DIR 或模型缓存不完整。\n\
                 先准备缓存（首次约 465MB），再运行：\n\
                 FASTEMBED_CACHE_DIR=<缓存根目录> cargo test --test memory_retrieval_calibration -- --ignored --nocapture"
            );
            return None;
        }
    };

    let temp = tempfile::tempdir().expect("临时目录创建失败");
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("数据目录创建失败");
    let db = Database::open_in_memory().expect("内存库打开失败");
    db.with_conn(|conn| {
        migration::run_migrations(conn)?;
        Ok(())
    })
    .expect("迁移失败");

    // 用真实缓存目录构建 embedder：LocalEmbedder 会直接复用已下载文件。
    let embedder = Arc::new(LocalEmbedder::new(&cache_dir));
    let service = MemoryService::with_embedder(data_dir, embedder);

    for (index, content) in SEMANTIC_CORPUS.iter().enumerate() {
        let category = if index % 3 == 0 {
            MemoryCategory::Preference
        } else {
            MemoryCategory::Fact
        };
        service
            .create(&db, manual_input(content, category))
            .await
            .unwrap_or_else(|error| panic!("写入语义记忆 #{index} 失败：{error}"));
    }

    // 与 QA 脚本同构的干扰记忆。
    for index in 0..NOISE_COUNT {
        let content = format!("QA2 干扰记忆 #{index}：用于校准无关查询的候选集");
        service
            .create(&db, manual_input(&content, MemoryCategory::Other))
            .await
            .unwrap_or_else(|error| panic!("写入干扰记忆 #{index} 失败：{error}"));
    }

    Some(Fixture {
        db,
        service,
        _temp: temp,
    })
}

async fn corpus_size(fx: &Fixture) -> i64 {
    fx.service
        .stats(&fx.db)
        .expect("统计应成功")
        .total
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "需要本地 e5-small 模型缓存；用 FASTEMBED_CACHE_DIR 指定后以 --ignored 运行"]
async fn negative_queries_return_no_memories() {
    let Some(fx) = build_fixture().await else {
        return;
    };
    assert_eq!(corpus_size(&fx).await, 66, "候选集应为 66 条");

    let mut leaked = Vec::new();
    for query in NEGATIVE_QUERIES {
        let outcome = fx
            .service
            .search(&fx.db, query, None, None, None, false, 10)
            .await
            .unwrap_or_else(|error| panic!("检索「{query}」失败：{error}"));
        println!(
            "无关查询「{query}」：命中 {} 条 -> {:?}",
            outcome.total,
            outcome
                .items
                .iter()
                .map(|hit| (hit.memory.content.as_str(), hit.score))
                .collect::<Vec<_>>()
        );
        if outcome.total != 0 {
            leaked.push((query.to_string(), outcome.total));
        }
    }
    assert!(
        leaked.is_empty(),
        "以下无关查询漏过门控（应返回 0 条）：{leaked:?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "需要本地 e5-small 模型缓存；用 FASTEMBED_CACHE_DIR 指定后以 --ignored 运行"]
async fn positive_queries_rank_expected_memory_first() {
    let Some(fx) = build_fixture().await else {
        return;
    };

    let mut failures = Vec::new();
    for (query, want, expect_dropped) in POSITIVE_QUERIES {
        let outcome = fx
            .service
            .search(&fx.db, query, None, None, None, false, 10)
            .await
            .unwrap_or_else(|error| panic!("检索「{query}」失败：{error}"));

        let first = outcome.items.first();
        println!(
            "正例「{query}」（期望含「{want}」{}）：命中 {} 条 -> {:?}",
            if *expect_dropped {
                "，按设计允许被丢弃"
            } else {
                ""
            },
            outcome.total,
            first.map(|hit| (hit.memory.content.as_str(), hit.score))
        );

        if *expect_dropped {
            // 零字面重叠的极弱正例：不要求命中，但如果命中就必须排第一。
            if let Some(hit) = first {
                if !hit.memory.content.contains(want) {
                    failures.push(format!("「{query}」命中但首位不是期望记忆"));
                }
            }
            continue;
        }

        match first {
            Some(hit) if hit.memory.content.contains(want) => {}
            _ => failures.push(format!(
                "「{query}」未命中期望记忆（期望含「{want}」）"
            )),
        }
    }
    assert!(
        failures.is_empty(),
        "正例回归失败：\n{}",
        failures.join("\n")
    );
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "需要本地 e5-small 模型缓存；用 FASTEMBED_CACHE_DIR 指定后以 --ignored 运行"]
async fn archived_memory_is_only_visible_when_requested() {
    let Some(fx) = build_fixture().await else {
        return;
    };
    let listed = fx
        .service
        .list(
            &fx.db,
            MemoryListQuery {
                query: Some("花生".to_string()),
                category: None,
                source: None,
                status: None,
                time_range: None,
                limit: 5,
                offset: 0,
            },
        )
        .expect("列表应成功");
    let memory_id = listed.items[0].id.clone();

    fx.service
        .set_status(&fx.db, &memory_id, MemoryStatus::Archived)
        .await
        .expect("归档应成功");

    let active_only = fx
        .service
        .search(&fx.db, "点餐要注意什么", None, None, None, true, 5)
        .await
        .expect("活跃检索应成功");
    assert!(
        active_only
            .items
            .iter()
            .all(|hit| hit.memory.status == MemoryStatus::Active),
        "默认检索不应包含归档记忆"
    );

    let with_archived = fx
        .service
        .search(
            &fx.db,
            "点餐要注意什么",
            None,
            None,
            Some(MemoryStatus::Archived),
            false,
            5,
        )
        .await
        .expect("归档检索应成功");
    assert!(
        with_archived
            .items
            .iter()
            .any(|hit| hit.memory.status == MemoryStatus::Archived),
        "显式筛选归档时应能看到归档记忆"
    );
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "需要本地 e5-small 模型缓存；用 FASTEMBED_CACHE_DIR 指定后以 --ignored 运行"]
async fn update_and_delete_round_trip_on_real_model() {
    let Some(fx) = build_fixture().await else {
        return;
    };
    let listed = fx
        .service
        .list(
            &fx.db,
            MemoryListQuery {
                query: Some("花生".to_string()),
                category: None,
                source: None,
                status: None,
                time_range: None,
                limit: 5,
                offset: 0,
            },
        )
        .expect("列表应成功");
    let memory_id = listed.items[0].id.clone();

    fx.service
        .update(
            &fx.db,
            &memory_id,
            UpdateMemoryInput {
                content: Some("用户对花生和坚果都过敏".to_string()),
                category: Some(MemoryCategory::Preference),
                evidence: None,
            },
        )
        .await
        .expect("更新应成功");

    let hits = fx
        .service
        .search(&fx.db, "对什么食物过敏", None, None, None, false, 5)
        .await
        .expect("检索应成功");
    assert_eq!(
        hits.items.first().map(|hit| hit.memory.content.as_str()),
        Some("用户对花生和坚果都过敏")
    );

    fx.service
        .delete(&fx.db, &memory_id)
        .await
        .expect("删除应成功");
    let after_delete = fx
        .service
        .search(&fx.db, "对什么食物过敏", None, None, None, false, 5)
        .await
        .expect("检索应成功");
    assert!(
        after_delete
            .items
            .iter()
            .all(|hit| hit.memory.id != memory_id),
        "删除后不应再被检索到"
    );
}

/// 供调参直接观察分数分布：打印每条命中的 semantic / lexical / combined。
#[tokio::test(flavor = "multi_thread")]
#[ignore = "需要本地 e5-small 模型缓存；用 FASTEMBED_CACHE_DIR 指定后以 --ignored 运行"]
async fn print_score_distribution_for_tuning() {
    let Some(fx) = build_fixture().await else {
        return;
    };
    let embedder = LocalEmbedder::new(&model_cache_dir().expect("缓存目录已确认"));

    let rows = fx
        .db
        .with_conn(|conn| app_lib::memory::store::list_memory_rows_for_search(conn, true))
        .expect("读取候选失败");
    let docs: Vec<app_lib::memory::retrieval::RetrievalDoc> = rows
        .iter()
        .enumerate()
        .map(|(index, row)| app_lib::memory::retrieval::RetrievalDoc {
            index,
            embedding: app_lib::memory::vector::decode_embedding(&row.embedding),
            content: row.content.clone(),
        })
        .collect();

    let config = app_lib::memory::retrieval::RetrievalConfig::default();
    println!("配置：{config:?}");
    println!("候选 {} 条", docs.len());

    for query in NEGATIVE_QUERIES.iter().chain(POSITIVE_QUERIES.iter().map(|(q, ..)| q)) {
        let vectors = app_lib::memory::embedder::Embedder::embed(
            &embedder,
            vec![query.to_string()],
            EmbedKind::Query,
        )
        .await
        .expect("查询向量化失败");
        let ranked =
            app_lib::memory::retrieval::rank(&vectors[0], query, &docs, &config, 3);
        println!(
            "「{query}」过门控 {} 条：{:?}",
            ranked.total,
            ranked
                .hits
                .iter()
                .map(|hit| (
                    docs[hit.index].content.chars().take(14).collect::<String>(),
                    (hit.semantic * 1000.0).round() / 1000.0,
                    (hit.lexical * 1000.0).round() / 1000.0,
                    (hit.score * 1000.0).round() / 1000.0,
                ))
                .collect::<Vec<_>>()
        );
    }
}
