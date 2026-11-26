//! 自动召回块：按当前用户消息检索活跃记忆，生成固定的参考块。
//!
//! 召回块只追加到本次请求的最新用户消息末尾，不写回节点、不进入系统提示词。

use crate::error::AppResult;
use crate::memory::models::MemoryStatus;
use crate::memory::service::MemoryService;
use crate::store::db::Database;

pub const RECALL_TOP_K: usize = 5;
pub const RECALL_BUDGET_CHARS: usize = 800;
pub const RECALL_ITEM_CHARS: usize = 160;

const RECALL_HEADER: &str = "【相关长期记忆（自动召回，可能过时）】\n\
以下内容来自过去的对话，可能与当前情况不一致；若与用户当前说法冲突，以当前说法为准。";

/// 用最新用户消息检索活跃记忆并生成召回块；无命中返回 `None`。
///
/// 相关性与门控完全交给 [`MemoryService::search`]：它已经过滤掉无关项，
/// 这里不再叠加阈值，避免两处口径漂移。
pub async fn build_recall_block(
    service: &MemoryService,
    db: &Database,
    query: &str,
) -> AppResult<Option<String>> {
    let query = query.trim();
    if query.is_empty() {
        return Ok(None);
    }

    let outcome = service
        .search(
            db,
            query,
            None,
            None,
            Some(MemoryStatus::Active),
            true,
            RECALL_TOP_K,
        )
        .await?;
    let contents = outcome
        .items
        .into_iter()
        .map(|hit| hit.memory.content)
        .collect::<Vec<_>>();

    Ok(render_recall_block(&contents))
}

/// 按分数从高到低渲染：每条截断到 160 字符。
///
/// 预算不够时跳过该条继续尝试后面的短条目，而不是直接截断整个块——
/// 这样高分长条目不会把本来装得下的低分短条目一起挤掉。
fn render_recall_block(contents: &[String]) -> Option<String> {
    if contents.is_empty() {
        return None;
    }

    let mut block = String::from(RECALL_HEADER);
    let mut used = block.chars().count();
    let mut included = 0usize;
    for content in contents {
        let content = content.trim();
        if content.is_empty() {
            continue;
        }
        let truncated = truncate_chars(content, RECALL_ITEM_CHARS);
        let line = format!("\n- {truncated}");
        let line_chars = line.chars().count();
        if used + line_chars > RECALL_BUDGET_CHARS {
            continue;
        }
        used += line_chars;
        block.push_str(&line);
        included += 1;
    }

    if included == 0 {
        return None;
    }
    Some(block)
}

fn truncate_chars(value: &str, max_chars: usize) -> String {
    value.chars().take(max_chars).collect()
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::memory::embedder::FakeEmbedder;
    use crate::memory::models::MemorySource;
    use crate::memory::service::CreateMemoryInput;
    use crate::store::migration;

    const FAKE_DIM: usize = 8;

    struct Fixture {
        db: Database,
        service: MemoryService,
        _temp: tempfile::TempDir,
    }

    fn fixture() -> Fixture {
        let temp = tempfile::tempdir().expect("临时目录创建失败");
        let data_dir = temp.path().join("data");
        std::fs::create_dir_all(&data_dir).expect("数据目录创建失败");
        let db = Database::open_in_memory().expect("内存库打开失败");
        db.with_conn(|conn| {
            migration::run_migrations(conn)?;
            Ok(())
        })
        .expect("迁移失败");
        let service =
            MemoryService::with_embedder(data_dir, Arc::new(FakeEmbedder::new(FAKE_DIM)));
        Fixture {
            db,
            service,
            _temp: temp,
        }
    }

    async fn create_memory(fixture: &Fixture, content: &str) -> String {
        fixture
            .service
            .create(
                &fixture.db,
                CreateMemoryInput {
                    content: content.to_string(),
                    category: None,
                    source: MemorySource::Manual,
                    source_conversation_id: None,
                    source_node_id: None,
                    source_excerpt: None,
                    evidence: None,
                },
            )
            .await
            .expect("创建记忆应成功")
            .id
    }

    #[tokio::test]
    async fn block_contains_matching_content_without_ids() {
        let fx = fixture();
        let first = create_memory(&fx, "用户对花生过敏").await;
        let second = create_memory(&fx, "用户偏好简洁回答").await;

        let block = build_recall_block(&fx.service, &fx.db, "用户对花生过敏")
            .await
            .expect("召回应成功")
            .expect("应命中记忆");

        assert!(block.contains("【相关长期记忆（自动召回，可能过时）】"));
        assert!(block.contains("以当前说法为准"));
        assert!(block.contains("用户对花生过敏"));
        assert!(!block.contains(&first));
        assert!(!block.contains(&second));
    }

    #[tokio::test]
    async fn empty_query_returns_none() {
        let fx = fixture();
        create_memory(&fx, "用户对花生过敏").await;
        assert!(build_recall_block(&fx.service, &fx.db, "   ")
            .await
            .expect("召回应成功")
            .is_none());
    }

    #[tokio::test]
    async fn archived_memory_is_not_recalled() {
        let fx = fixture();
        let id = create_memory(&fx, "用户对花生过敏").await;
        fx.service
            .set_status(&fx.db, &id, MemoryStatus::Archived)
            .await
            .expect("归档应成功");

        assert!(build_recall_block(&fx.service, &fx.db, "用户对花生过敏")
            .await
            .expect("召回应成功")
            .is_none());
    }

    #[test]
    fn long_content_is_truncated_per_item() {
        let contents = vec!["长".repeat(RECALL_ITEM_CHARS + 40)];
        let block = render_recall_block(&contents).expect("应生成召回块");
        let line = block
            .lines()
            .find(|line| line.starts_with("- "))
            .expect("应包含条目");
        assert_eq!(line.chars().count(), 2 + RECALL_ITEM_CHARS);
    }

    #[test]
    fn budget_drops_lowest_ranked_items_first() {
        let contents = (0..6)
            .map(|index| format!("条目{index}：{}", "字".repeat(200)))
            .collect::<Vec<_>>();
        let block = render_recall_block(&contents).expect("应生成召回块");

        assert!(block.chars().count() <= RECALL_BUDGET_CHARS);
        assert!(block.contains("条目0"));
        assert!(!block.contains("条目5"), "低分条目应被预算丢弃");
        let item_count = block.lines().filter(|line| line.starts_with("- ")).count();
        assert!(item_count >= 1 && item_count < contents.len());
    }

    #[test]
    fn empty_contents_produce_none() {
        assert!(render_recall_block(&[]).is_none());
        assert!(render_recall_block(&["   ".to_string()]).is_none());
    }
}
