//! 记忆业务服务：去重、向量化、变更历史、证据记录与清理待办。
//!
//! 本模块是记忆数据的唯一写入口，命令层与内置 MCP 工具都通过它落库。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Instant;

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::llm::secret_store::SecretStore;
use crate::memory::embedder::{
    EmbedKind, Embedder, LocalEmbedder, EMBEDDING_MODEL_ID,
};
use crate::memory::evidence::{
    self, EvidenceInput, EvidenceFileMeta, PreparedEvidence,
};
use crate::memory::hash::{normalize_content, sanitize_memory_content, sha256_hex};
use crate::memory::models::{
    EvidenceCleanupItem, MemoryCategory, MemoryDetail, MemoryEmbeddingConfig,
    MemoryEmbeddingRebuildState, MemoryEmbeddingRebuildStatus, MemoryEmbeddingSource,
    MemoryEmbeddingState, MemoryEmbeddingStatus, MemoryEvidenceDetail, MemoryEvidencePolicy,
    MemoryEvidenceRef, MemoryHistoryEntry, MemoryHistoryEvent, MemoryListResult, MemoryRecord,
    MemorySearchHit, MemorySettings, MemorySource, MemoryStats, MemoryStatus,
    TestMemoryEmbeddingResult,
};
use crate::memory::remote_embedder::{self, RemoteEmbeddingTarget};
use crate::memory::retrieval;
use crate::memory::store::{
    self, MemoryCleanupRow, MemoryEvidenceLinkRow, MemoryEvidenceRow, MemoryHistoryRow, MemoryRow,
};
use crate::memory::vector::{decode_embedding, encode_embedding};
use crate::session::now_millis;
use crate::store::db::Database;
use crate::store::model_config_store;

/// 记忆内容与来源摘要的长度上限。
const CONTENT_MAX_CHARS: usize = 2000;
const SOURCE_EXCERPT_MAX_CHARS: usize = 500;
const PROMPT_EXCERPT_MAX_CHARS: usize = 200;
const APPROVAL_SUMMARY_MAX_CHARS: usize = 120;
const AUTO_RECALL_SETTING_KEY: &str = "memory.auto_recall_enabled";
const EVIDENCE_POLICY_SETTING_KEY: &str = "memory.evidence_policy";
const EMBEDDING_CONFIG_SETTING_KEY: &str = "memory.embedding_config";
const REBUILD_BATCH_SIZE: usize = 16;
const WEEK_MILLIS: i64 = 7 * 24 * 3600 * 1000;

/// 远程词嵌入运行态缓存：记录最近一次成功获取的维度与错误信息（不落库）。
#[derive(Debug, Clone, Default)]
struct RemoteEmbeddingRuntime {
    key: Option<String>,
    dim: usize,
    last_error: Option<String>,
}

/// 根据记忆模型配置生成落库用的 `embedding_model` 标识。
pub fn embedding_model_id_for_config(config: &MemoryEmbeddingConfig) -> String {
    match config.source {
        MemoryEmbeddingSource::Local => EMBEDDING_MODEL_ID.to_string(),
        MemoryEmbeddingSource::Remote => {
            let model = config.model.as_deref().map(str::trim).unwrap_or("");
            if model.is_empty() {
                "remote:".to_string()
            } else {
                format!("remote:{model}")
            }
        }
    }
}

fn remote_runtime_key(config_id: &str, model: &str) -> String {
    format!("{config_id}::{model}")
}

#[derive(Debug, Clone)]
pub struct CreateMemoryInput {
    pub content: String,
    pub category: Option<MemoryCategory>,
    pub source: MemorySource,
    pub source_conversation_id: Option<String>,
    pub source_node_id: Option<String>,
    pub source_excerpt: Option<String>,
    pub evidence: Option<EvidenceInput>,
}

#[derive(Debug, Clone)]
pub struct UpdateMemoryInput {
    pub content: Option<String>,
    pub category: Option<MemoryCategory>,
    pub evidence: Option<EvidenceInput>,
}

#[derive(Debug, Clone)]
pub struct MemoryListQuery {
    pub query: Option<String>,
    pub category: Option<MemoryCategory>,
    pub source: Option<MemorySource>,
    pub status: Option<MemoryStatus>,
    pub time_range: Option<String>,
    pub limit: usize,
    pub offset: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteMemoryResult {
    pub deleted: bool,
    /// 被删记忆的内容摘要，供工具结果与审批卡展示，避免界面出现裸 id。
    pub content_summary: String,
    pub evidence_cleanup_pending: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceSearchHit {
    pub evidence_id: String,
    pub prompt_excerpt: String,
    pub file_names: Vec<String>,
    pub status: MemoryStatus,
    pub updated_at: i64,
}

/// 语义检索结果：`total` 是过门控后的真实条数，`items` 最多 `limit` 条。
#[derive(Debug, Clone, Default)]
pub struct MemorySearchOutcome {
    pub items: Vec<MemorySearchHit>,
    pub total: usize,
}

/// 创建结果：区分新建与命中已有记录，供页面提示与工具返回 `event` 使用。
#[derive(Debug, Clone)]
pub struct CreateOutcome {
    pub record: MemoryRecord,
    /// `false` 表示命中同哈希的既有记忆（未新增行）。
    pub created: bool,
    /// 命中的既有记忆原本是归档状态，本次已恢复为活跃。
    pub restored: bool,
    /// 命中既有记录时的原分类；新建时为 `None`。
    pub existing_category: Option<MemoryCategory>,
    /// 本次请求的分类是否与最终记录一致；`false` 说明用户的分类被忽略。
    pub category_applied: bool,
}

/// 一次证据准备的结果与写入数据库所需的提示词元数据。
struct PreparedEvidenceLink {
    prompt: String,
    prompt_hash: String,
    prepared: PreparedEvidence,
}

pub struct MemoryService {
    data_dir: PathBuf,
    embedder: Arc<dyn Embedder>,
    embedding_config: StdMutex<MemoryEmbeddingConfig>,
    remote_runtime: StdMutex<RemoteEmbeddingRuntime>,
    rebuild_status: StdMutex<MemoryEmbeddingRebuildStatus>,
    rebuild_lock: tokio::sync::Mutex<()>,
    write_lock: tokio::sync::Mutex<()>,
}

impl MemoryService {
    pub fn new(data_dir: PathBuf) -> Self {
        let embedder = Arc::new(LocalEmbedder::new(&data_dir));
        Self {
            data_dir,
            embedder,
            embedding_config: StdMutex::new(MemoryEmbeddingConfig::default()),
            remote_runtime: StdMutex::new(RemoteEmbeddingRuntime::default()),
            rebuild_status: StdMutex::new(MemoryEmbeddingRebuildStatus::default()),
            rebuild_lock: tokio::sync::Mutex::new(()),
            write_lock: tokio::sync::Mutex::new(()),
        }
    }

    /// 注入自定义向量模型（测试替身或指定缓存目录的真实模型）。
    ///
    /// 集成测试需要用真实 e5-small 校准阈值，而默认构造函数把缓存目录绑在
    /// 应用数据目录下，因此这里保留一个可注入的公开入口。
    pub fn with_embedder(data_dir: PathBuf, embedder: Arc<dyn Embedder>) -> Self {
        Self {
            data_dir,
            embedder,
            embedding_config: StdMutex::new(MemoryEmbeddingConfig::default()),
            remote_runtime: StdMutex::new(RemoteEmbeddingRuntime::default()),
            rebuild_status: StdMutex::new(MemoryEmbeddingRebuildStatus::default()),
            rebuild_lock: tokio::sync::Mutex::new(()),
            write_lock: tokio::sync::Mutex::new(()),
        }
    }

    /// 启动时从 `app_settings` 恢复持久化的词嵌入模型配置；缺失或损坏时保持本地默认。
    pub fn sync_embedding_config_from_db(&self, db: &Database) {
        if let Ok(config) = self.read_embedding_config_from_db(db) {
            *self.lock_embedding_config() = config;
        }
    }

    fn lock_embedding_config(&self) -> std::sync::MutexGuard<'_, MemoryEmbeddingConfig> {
        self.embedding_config
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_remote_runtime(&self) -> std::sync::MutexGuard<'_, RemoteEmbeddingRuntime> {
        self.remote_runtime
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_rebuild_status(&self) -> std::sync::MutexGuard<'_, MemoryEmbeddingRebuildStatus> {
        self.rebuild_status
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn current_embedding_config(&self) -> MemoryEmbeddingConfig {
        self.lock_embedding_config().clone()
    }

    fn read_embedding_config_from_db(&self, db: &Database) -> AppResult<MemoryEmbeddingConfig> {
        let raw = db.with_conn(|conn| store::get_app_setting(conn, EMBEDDING_CONFIG_SETTING_KEY))?;
        let Some(text) = raw else {
            return Ok(MemoryEmbeddingConfig::default());
        };
        let parsed = serde_json::from_str::<MemoryEmbeddingConfig>(&text).unwrap_or_default();
        Ok(normalize_embedding_config(parsed))
    }

    pub async fn create(&self, db: &Database, input: CreateMemoryInput) -> AppResult<MemoryRecord> {
        let (outcome, _warnings) = self.create_with_warnings(db, input).await?;
        Ok(outcome.record)
    }

    /// 创建记忆并返回原始依据准备阶段的警告；`create` 只保留记录本身。
    ///
    /// 返回 [`CreateOutcome`] 让调用方区分新建 / 复用 / 从归档恢复：
    /// 手动页面据此提示「已存在相同内容」，工具据此返回 `event: NONE`。
    pub async fn create_with_warnings(
        &self,
        db: &Database,
        input: CreateMemoryInput,
    ) -> AppResult<(CreateOutcome, Vec<String>)> {
        let CreateMemoryInput {
            content,
            category,
            source,
            source_conversation_id,
            source_node_id,
            source_excerpt,
            evidence,
        } = input;

        let sanitized = sanitize_memory_content(&content);
        if sanitized.is_empty() && !content.trim().is_empty() {
            return Err(AppError::InvalidInput("记忆内容不能是自动召回块".into()));
        }
        let content = normalize_content(&sanitized);
        validate_memory_content(&content)?;
        let category = category.unwrap_or(MemoryCategory::Other);
        // 来源摘要与内容同源，必须一起清洗：否则召回块会从摘要列回流到检索结果。
        let source_excerpt = source_excerpt.map(|value| {
            let cleaned = sanitize_memory_content(&value);
            truncate_chars(cleaned.trim(), SOURCE_EXCERPT_MAX_CHARS)
        });
        let hash = sha256_hex(&content);

        // 证据目录准备与数据库写入串行化，避免并发下重复建目录。
        let _write_guard = self.write_lock.lock().await;

        // 先查哈希再推理：重复内容不该白付一次向量成本，也不该因模型不可用而失败。
        if let Some(existing) = db.with_conn(|conn| store::find_memory_row_by_hash(conn, &hash))? {
            let now = now_millis();
            let restore = existing.status == MemoryStatus::Archived.as_str();
            let prepared_link = self.prepare_evidence_link(db, evidence).await?;
            let warnings = collect_evidence_warnings(&prepared_link);
            let existing_category = MemoryCategory::from_db(&existing.category)
                .unwrap_or(MemoryCategory::Other);
            let write_result = db.with_conn(|conn| {
                let tx = conn.transaction()?;
                if restore {
                    store::update_memory_status_row(
                        &tx,
                        &existing.id,
                        MemoryStatus::Active.as_str(),
                        now,
                    )?;
                    store::insert_history_row(
                        &tx,
                        &MemoryHistoryRow {
                            id: uuid::Uuid::new_v4().to_string(),
                            memory_id: existing.id.clone(),
                            event: MemoryHistoryEvent::Restore.as_str().to_string(),
                            old_content: Some(existing.content.clone()),
                            new_content: Some(existing.content.clone()),
                            source: Some(existing.source.clone()),
                            created_at: now,
                        },
                    )?;
                }
                if let Some(link) = &prepared_link {
                    insert_prepared_link(&tx, &existing.id, link, now)?;
                }
                tx.commit()?;
                Ok(())
            });
            if let Err(error) = write_result {
                remove_created_evidence_dir(&self.data_dir, prepared_link.as_ref());
                return Err(error);
            }
            // 重复内容不新增行、不重复写 ADD 历史。
            let id = existing.id;
            let record = db.with_conn(|conn| {
                let row = store::find_memory_row(conn, &id)?
                    .ok_or_else(|| AppError::NotFound(format!("记忆 {id} 不存在")))?;
                build_record(conn, &row)
            })?;
            return Ok((
                CreateOutcome {
                    record,
                    created: false,
                    restored: restore,
                    existing_category: Some(existing_category),
                    category_applied: existing_category == category,
                },
                warnings,
            ));
        }

        let (embedding, embedding_model_id, _) =
            self.embed_one(db, &content, EmbedKind::Passage).await?;
        let embedding_bytes = encode_embedding(&embedding);
        let embedding_dim = embedding.len() as i64;
        let prepared_link = self.prepare_evidence_link(db, evidence).await?;
        let warnings = collect_evidence_warnings(&prepared_link);
        let id = uuid::Uuid::new_v4().to_string();
        let now = now_millis();
        let row = MemoryRow {
            id: id.clone(),
            content: content.clone(),
            category: category.as_str().to_string(),
            source: source.as_str().to_string(),
            source_conversation_id,
            source_conversation_title: None,
            source_node_id,
            source_excerpt,
            status: MemoryStatus::Active.as_str().to_string(),
            hash: hash.clone(),
            embedding: embedding_bytes,
            embedding_model: embedding_model_id,
            embedding_dim,
            metadata_json: "{}".to_string(),
            created_at: now,
            updated_at: now,
        };

        let write_result = db.with_conn(|conn| {
            let tx = conn.transaction()?;
            store::insert_memory_row(&tx, &row)?;
            if let Some(link) = &prepared_link {
                insert_prepared_link(&tx, &row.id, link, now)?;
            }
            store::insert_history_row(
                &tx,
                &MemoryHistoryRow {
                    id: uuid::Uuid::new_v4().to_string(),
                    memory_id: row.id.clone(),
                    event: MemoryHistoryEvent::Add.as_str().to_string(),
                    old_content: None,
                    new_content: Some(row.content.clone()),
                    source: Some(row.source.clone()),
                    created_at: now,
                },
            )?;
            tx.commit()?;
            Ok(())
        });
        if let Err(error) = write_result {
            remove_created_evidence_dir(&self.data_dir, prepared_link.as_ref());
            return Err(error);
        }

        let record = db.with_conn(|conn| build_record(conn, &row))?;
        Ok((
            CreateOutcome {
                record,
                created: true,
                restored: false,
                existing_category: None,
                category_applied: true,
            },
            warnings,
        ))
    }

    pub async fn update(
        &self,
        db: &Database,
        id: &str,
        input: UpdateMemoryInput,
    ) -> AppResult<MemoryRecord> {
        let (record, _warnings) = self.update_with_warnings(db, id, input).await?;
        Ok(record)
    }

    /// 更新记忆并返回原始依据准备阶段的警告；`update` 只保留记录本身。
    pub async fn update_with_warnings(
        &self,
        db: &Database,
        id: &str,
        input: UpdateMemoryInput,
    ) -> AppResult<(MemoryRecord, Vec<String>)> {
        let UpdateMemoryInput {
            content,
            category,
            evidence,
        } = input;

        // 写锁内重读：避免并发更新用过期旧值写历史（TOCTOU）。
        let _write_guard = self.write_lock.lock().await;
        let existing = db
            .with_conn(|conn| store::find_memory_row(conn, id))?
            .ok_or_else(|| AppError::NotFound(format!("记忆 {id} 不存在")))?;

        let content_update = match content {
            Some(raw) => {
                let sanitized = sanitize_memory_content(&raw);
                if sanitized.is_empty() && !raw.trim().is_empty() {
                    return Err(AppError::InvalidInput("记忆内容不能是自动召回块".into()));
                }
                let normalized = normalize_content(&sanitized);
                validate_memory_content(&normalized)?;
                let hash = sha256_hex(&normalized);
                // 改成本已存在的另一条记忆内容时会撞唯一索引，这里提前给出可读错误。
                if hash != existing.hash {
                    if let Some(other) = db.with_conn(|conn| store::find_memory_row_by_hash(conn, &hash))? {
                        if other.id != id {
                            return Err(AppError::InvalidInput(
                                "已存在相同的记忆内容，请直接编辑那条记忆".into(),
                            ));
                        }
                    }
                }
                let (embedding, embedding_model_id, _) =
                    self.embed_one(db, &normalized, EmbedKind::Passage).await?;
                let dim = embedding.len() as i64;
                Some((
                    normalized,
                    hash,
                    encode_embedding(&embedding),
                    embedding_model_id,
                    dim,
                ))
            }
            None => None,
        };

        let prepared_link = self.prepare_evidence_link(db, evidence).await?;
        let warnings = collect_evidence_warnings(&prepared_link);
        let now = now_millis();

        let old_content = existing.content.clone();
        let new_content = content_update
            .as_ref()
            .map(|(content, ..)| content.clone())
            .unwrap_or_else(|| existing.content.clone());
        let history_content = new_content.clone();
        let category_value = category;
        let content_changed = content_update.is_some() && new_content != old_content;
        let category_changed = category_value
            .map(|value| value.as_str() != existing.category)
            .unwrap_or(false);
        let has_change = content_changed
            || category_changed
            || prepared_link.is_some();

        let write_result = db.with_conn(|conn| {
            let tx = conn.transaction()?;
            match &content_update {
                Some((content, hash, embedding, embedding_model_id, dim)) => {
                    store::update_memory_content_row(
                        &tx,
                        id,
                        content,
                        hash,
                        embedding,
                        embedding_model_id,
                        *dim,
                        category_value.map(MemoryCategory::as_str),
                        now,
                    )?;
                }
                None => {
                    if category_value.is_some() {
                        // 只改分类：沿用原有内容与向量，避免额外查询。
                        store::update_memory_content_row(
                            &tx,
                            id,
                            &existing.content,
                            &existing.hash,
                            &existing.embedding,
                            &existing.embedding_model,
                            existing.embedding_dim,
                            category_value.map(MemoryCategory::as_str),
                            now,
                        )?;
                    }
                }
            }
            if let Some(link) = &prepared_link {
                insert_prepared_link(&tx, id, link, now)?;
            }
            // 没有任何实际变化时不写历史，避免时间线里堆空事件。
            if has_change {
                store::insert_history_row(
                    &tx,
                    &MemoryHistoryRow {
                        id: uuid::Uuid::new_v4().to_string(),
                        memory_id: id.to_string(),
                        event: MemoryHistoryEvent::Update.as_str().to_string(),
                        old_content: Some(old_content.clone()),
                        new_content: Some(history_content.clone()),
                        source: Some(existing.source.clone()),
                        created_at: now,
                    },
                )?;
            }
            tx.commit()?;
            Ok(())
        });
        if let Err(error) = write_result {
            remove_created_evidence_dir(&self.data_dir, prepared_link.as_ref());
            return Err(error);
        }

        let record = db.with_conn(|conn| {
            let row = store::find_memory_row(conn, id)?
                .ok_or_else(|| AppError::NotFound(format!("记忆 {id} 不存在")))?;
            build_record(conn, &row)
        })?;
        Ok((record, warnings))
    }

    pub fn get(&self, db: &Database, id: &str) -> AppResult<MemoryDetail> {
        let (memory, history, evidence_rows) = db.with_conn(|conn| {
            let row = store::find_memory_row(conn, id)?
                .ok_or_else(|| AppError::NotFound(format!("记忆 {id} 不存在")))?;
            let memory = build_record(conn, &row)?;
            let history = store::list_history_rows(conn, id)?
                .into_iter()
                .map(to_history_entry)
                .collect::<Vec<_>>();
            let evidence_rows = store::list_evidence_with_links_for_memory(conn, id)?;
            Ok((memory, history, evidence_rows))
        })?;

        let mut evidence_details = Vec::with_capacity(evidence_rows.len());
        for (row, used_files_json) in evidence_rows {
            let user_prompt = evidence::read_user_prompt(&self.data_dir, &row.id)?
                .unwrap_or_else(|| row.prompt_excerpt.clone());
            evidence_details.push(MemoryEvidenceDetail {
                evidence_id: row.id.clone(),
                dir: row.dir.clone(),
                prompt_excerpt: row.prompt_excerpt.clone(),
                files: evidence::parse_used_files(&used_files_json),
                status: memory_status_from_db(&row.status),
                created_at: row.created_at,
                user_prompt,
            });
        }

        Ok(MemoryDetail {
            memory,
            history,
            evidence: evidence_details,
        })
    }

    pub fn list(&self, db: &Database, query: MemoryListQuery) -> AppResult<MemoryListResult> {
        let query_text = query
            .query
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let limit = query.limit.clamp(1, 100) as i64;
        let offset = query.offset as i64;
        let (updated_after, updated_before) = resolve_time_range(query.time_range.as_deref());

        db.with_conn(|conn| {
            let (rows, total) = store::list_memory_rows(
                conn,
                query_text,
                query.category.map(MemoryCategory::as_str),
                query.source.map(MemorySource::as_str),
                query.status.map(MemoryStatus::as_str),
                updated_after,
                updated_before,
                limit,
                offset,
            )?;
            let mut items = Vec::with_capacity(rows.len());
            for row in &rows {
                items.push(build_record(conn, row)?);
            }
            Ok(MemoryListResult { items, total })
        })
    }

    /// 语义检索。
    ///
    /// `only_active` 为真时只比较活跃记忆；`status` 为额外精确过滤（与页面筛选一致）。
    /// 打分与门控由 [`crate::memory::retrieval`] 负责：无关查询返回空，不补满 top_k。
    pub async fn search(
        &self,
        db: &Database,
        query: &str,
        category: Option<MemoryCategory>,
        source: Option<MemorySource>,
        status: Option<MemoryStatus>,
        only_active: bool,
        limit: usize,
    ) -> AppResult<MemorySearchOutcome> {
        let query = query.trim();
        if query.is_empty() {
            return Err(AppError::InvalidInput("搜索关键词不能为空".into()));
        }
        let (query_vector, active_model_id, has_anisotropic_baseline) =
            self.embed_one(db, query, EmbedKind::Query).await?;
        let limit = limit.clamp(1, 50);

        // 只取行，不在持有连接锁的情况下做向量计算。
        let rows = db.with_conn(|conn| store::list_memory_rows_for_search(conn, !only_active))?;
        // 基线扣减只对带各向异性的真实本地 e5 模型启用：远程模型与测试替身没有该公共分量。
        let mut config = retrieval::RetrievalConfig::for_model(&active_model_id);
        if !has_anisotropic_baseline {
            config.small_corpus_cosine_baseline = 0.0;
        }

        let docs: Vec<retrieval::RetrievalDoc> = rows
            .iter()
            .enumerate()
            .filter(|(_, row)| !only_active || row.status == MemoryStatus::Active.as_str())
            .filter(|(_, row)| row.embedding_model == active_model_id)
            .filter(|(_, row)| category.map(|value| row.category == value.as_str()).unwrap_or(true))
            .filter(|(_, row)| source.map(|value| row.source == value.as_str()).unwrap_or(true))
            .filter(|(_, row)| status.map(|value| row.status == value.as_str()).unwrap_or(true))
            .map(|(index, row)| retrieval::RetrievalDoc {
                index,
                embedding: decode_embedding(&row.embedding),
                content: row.content.clone(),
            })
            .collect();

        let query_vector_for_task = query_vector.clone();
        let query_text = query.to_string();
        let ranked = tokio::task::spawn_blocking(move || {
            retrieval::rank(&query_vector_for_task, &query_text, &docs, &config, limit)
        })
        .await
        .map_err(|error| AppError::Internal(format!("检索打分失败：{error}")))?;

        let total = ranked.total;
        let mut items = Vec::with_capacity(ranked.hits.len());
        if !ranked.hits.is_empty() {
            db.with_conn(|conn| {
                for hit in ranked.hits {
                    let Some(row) = rows.get(hit.index) else {
                        continue;
                    };
                    items.push(MemorySearchHit {
                        memory: build_record(conn, row)?,
                        score: hit.score,
                    });
                }
                Ok(())
            })?;
        }
        Ok(MemorySearchOutcome { items, total })
    }

    /// 归档 / 恢复：写状态并记录 `ARCHIVE` / `RESTORE` 历史事件。
    pub async fn set_status(
        &self,
        db: &Database,
        id: &str,
        status: MemoryStatus,
    ) -> AppResult<MemoryRecord> {
        let _write_guard = self.write_lock.lock().await;
        db.with_conn(|conn| {
            let row = store::find_memory_row(conn, id)?
                .ok_or_else(|| AppError::NotFound(format!("记忆 {id} 不存在")))?;
            let now = now_millis();
            let unchanged = row.status == status.as_str();
            let event = match status {
                MemoryStatus::Archived => MemoryHistoryEvent::Archive,
                MemoryStatus::Active => MemoryHistoryEvent::Restore,
            };
            let tx = conn.transaction()?;
            store::update_memory_status_row(&tx, id, status.as_str(), now)?;
            // 状态未变时不写历史，避免时间线出现无意义事件。
            if !unchanged {
                store::insert_history_row(
                    &tx,
                    &MemoryHistoryRow {
                        id: uuid::Uuid::new_v4().to_string(),
                        memory_id: id.to_string(),
                        event: event.as_str().to_string(),
                        old_content: Some(row.content.clone()),
                        new_content: Some(row.content.clone()),
                        source: Some(row.source.clone()),
                        created_at: now,
                    },
                )?;
            }
            tx.commit()?;
            let updated = store::find_memory_row(conn, id)?
                .ok_or_else(|| AppError::NotFound(format!("记忆 {id} 不存在")))?;
            build_record(conn, &updated)
        })
    }

    pub async fn delete(&self, db: &Database, id: &str) -> AppResult<DeleteMemoryResult> {
        let _write_guard = self.write_lock.lock().await;
        db.with_conn(|conn| {
            let row = store::find_memory_row(conn, id)?
                .ok_or_else(|| AppError::NotFound(format!("记忆 {id} 不存在")))?;
            let now = now_millis();
            let content_summary = truncate_chars(row.content.trim(), APPROVAL_SUMMARY_MAX_CHARS);

            let tx = conn.transaction()?;
            // 关联行在事务内读取：与并发写入串行化后，计数才是可靠的。
            let links = store::list_evidence_links_for_memory(&tx, id)?;
            store::delete_memory_row(&tx, id)?;
            store::insert_history_row(
                &tx,
                &MemoryHistoryRow {
                    id: uuid::Uuid::new_v4().to_string(),
                    memory_id: id.to_string(),
                    event: MemoryHistoryEvent::Delete.as_str().to_string(),
                    old_content: Some(row.content.clone()),
                    new_content: None,
                    source: Some(row.source.clone()),
                    created_at: now,
                },
            )?;

            let mut pending = Vec::new();
            for link in links {
                let remaining = store::count_memories_for_evidence(&tx, &link.evidence_id)?;
                if remaining > 0 {
                    continue;
                }
                store::update_evidence_status_row(
                    &tx,
                    &link.evidence_id,
                    MemoryStatus::Archived.as_str(),
                    now,
                )?;
                store::insert_cleanup_row(
                    &tx,
                    &MemoryCleanupRow {
                        id: uuid::Uuid::new_v4().to_string(),
                        evidence_id: link.evidence_id.clone(),
                        status: "pending".to_string(),
                        created_at: now,
                        resolved_at: None,
                    },
                )?;
                pending.push(link.evidence_id);
            }
            tx.commit()?;

            // 证据目录不在这里删除，等待用户确认清理动作。
            Ok(DeleteMemoryResult {
                deleted: true,
                content_summary,
                evidence_cleanup_pending: pending,
            })
        })
    }

    pub fn stats(&self, db: &Database) -> AppResult<MemoryStats> {
        let week_start = now_millis() - WEEK_MILLIS;
        db.with_conn(|conn| store::read_memory_stats(conn, week_start))
    }

    /// 删除审批卡展示的内容摘要；仅 `delete_memory` 且能查到记忆时返回。
    pub fn approval_summary(
        &self,
        db: &Database,
        tool_name: &str,
        arguments_json: &str,
    ) -> Option<String> {
        if tool_name != "delete_memory" {
            return None;
        }
        let arguments: serde_json::Value = serde_json::from_str(arguments_json).ok()?;
        let id = arguments.get("id")?.as_str()?.trim();
        if id.is_empty() {
            return None;
        }
        let row = db.with_conn(|conn| store::find_memory_row(conn, id)).ok()??;
        Some(format!(
            "删除记忆：{}",
            truncate_chars(row.content.trim(), APPROVAL_SUMMARY_MAX_CHARS)
        ))
    }

    pub fn get_settings(&self, db: &Database) -> AppResult<MemorySettings> {
        let (recall_value, policy_value) = db.with_conn(|conn| {
            Ok((
                store::get_app_setting(conn, AUTO_RECALL_SETTING_KEY)?,
                store::get_app_setting(conn, EVIDENCE_POLICY_SETTING_KEY)?,
            ))
        })?;
        let auto_recall_enabled = match recall_value.as_deref().map(str::trim) {
            Some(raw) if raw == "0" || raw.eq_ignore_ascii_case("false") => false,
            _ => true,
        };
        // 默认全存：验收要求「默认存，用户可在记忆页改为都不存或交给 AI」。
        let evidence_policy = policy_value
            .as_deref()
            .map(str::trim)
            .and_then(MemoryEvidencePolicy::from_db)
            .unwrap_or(MemoryEvidencePolicy::All);
        Ok(MemorySettings {
            auto_recall_enabled,
            evidence_policy,
        })
    }

    pub fn save_settings(
        &self,
        db: &Database,
        settings: MemorySettings,
    ) -> AppResult<MemorySettings> {
        let recall_value = if settings.auto_recall_enabled { "1" } else { "0" };
        db.with_conn(|conn| {
            store::set_app_setting(conn, AUTO_RECALL_SETTING_KEY, recall_value, now_millis())?;
            store::set_app_setting(
                conn,
                EVIDENCE_POLICY_SETTING_KEY,
                settings.evidence_policy.as_str(),
                now_millis(),
            )
        })?;
        Ok(settings)
    }

    pub fn local_embedding_status(&self) -> MemoryEmbeddingStatus {
        self.embedder.status()
    }

    pub fn embedding_status(&self, db: &Database) -> MemoryEmbeddingStatus {
        let mut status = self.embedder.status();
        let config = self.current_embedding_config();
        let active_model_id = embedding_model_id_for_config(&config);
        let (total_memory_count, mismatched_memory_count) = db
            .with_conn(|conn| store::count_memories_embedding_mismatch(conn, &active_model_id))
            .unwrap_or((0, 0));

        status.source = config.source;
        status.total_memory_count = total_memory_count;
        status.mismatched_memory_count = mismatched_memory_count;
        status.rebuild = self.lock_rebuild_status().clone();

        if config.source == MemoryEmbeddingSource::Remote {
            let config_id = config.model_config_id.clone();
            let model = config.model.clone().unwrap_or_default();
            status.provider_config_id = config_id.clone();
            status.model = model.clone();

            let provider_row = config_id.as_deref().and_then(|id| {
                db.with_conn(|conn| model_config_store::find_model_config_row(conn, id))
                    .ok()
                    .flatten()
            });
            status.provider_name = provider_row.as_ref().map(|row| row.name.clone());

            let runtime = self.lock_remote_runtime().clone();
            let runtime_matches = config_id
                .as_deref()
                .map(|id| runtime.key.as_deref() == Some(remote_runtime_key(id, &model).as_str()))
                .unwrap_or(false);

            let observed_dim = if runtime_matches && runtime.dim > 0 {
                runtime.dim
            } else {
                0
            };
            status.dim = observed_dim;

            if config_id.is_none() || model.is_empty() {
                status.state = MemoryEmbeddingState::NotLoaded;
                status.error = None;
            } else if provider_row.is_none() {
                status.state = MemoryEmbeddingState::Failed;
                status.error = Some(
                    "所选服务商已删除，请重新选择记忆模型或切回本地内置模型".to_string(),
                );
            } else if runtime_matches && runtime.last_error.is_some() {
                status.state = MemoryEmbeddingState::Failed;
                status.error = runtime.last_error;
            } else {
                status.state = MemoryEmbeddingState::Ready;
                status.error = None;
            }
        }

        status
    }

    pub fn save_embedding_config(
        &self,
        db: &Database,
        input: MemoryEmbeddingConfig,
    ) -> AppResult<MemoryEmbeddingStatus> {
        let normalized = normalize_embedding_config(input);
        if normalized.source == MemoryEmbeddingSource::Remote {
            let config_id = normalized
                .model_config_id
                .as_deref()
                .ok_or_else(|| AppError::InvalidInput("请选择提供词嵌入的服务商".into()))?;
            let model = normalized
                .model
                .as_deref()
                .ok_or_else(|| AppError::InvalidInput("请选择或填写词嵌入模型 ID".into()))?;
            if model.is_empty() {
                return Err(AppError::InvalidInput("词嵌入模型 ID 不能为空".into()));
            }
            let exists = db
                .with_conn(|conn| model_config_store::find_model_config_row(conn, config_id))?
                .is_some();
            if !exists {
                return Err(AppError::NotFound(format!("模型服务商 {config_id} 不存在")));
            }
        }

        let encoded = serde_json::to_string(&normalized)
            .map_err(|err| AppError::Internal(format!("序列化记忆模型配置失败：{err}")))?;
        let now = now_millis();
        db.with_conn(|conn| {
            store::set_app_setting(conn, EMBEDDING_CONFIG_SETTING_KEY, &encoded, now)
        })?;

        *self.lock_embedding_config() = normalized.clone();
        // 切换配置后重置上次重建提示（运行中不覆盖）。
        {
            let mut rebuild = self.lock_rebuild_status();
            if rebuild.state != MemoryEmbeddingRebuildState::Running {
                *rebuild = MemoryEmbeddingRebuildStatus::default();
            }
        }
        if normalized.source == MemoryEmbeddingSource::Remote {
            let mut runtime = self.lock_remote_runtime();
            let next_key = normalized
                .model_config_id
                .as_deref()
                .zip(normalized.model.as_deref())
                .map(|(id, model)| remote_runtime_key(id, model));
            if runtime.key != next_key {
                *runtime = RemoteEmbeddingRuntime {
                    key: next_key,
                    dim: 0,
                    last_error: None,
                };
            } else {
                runtime.last_error = None;
            }
        }

        Ok(self.embedding_status(db))
    }

    /// 测试指定（或当前生效）的词嵌入模型连通性，并返回向量维度与延迟。
    pub async fn test_embedding(
        &self,
        db: &Database,
        secrets: &SecretStore,
        source: MemoryEmbeddingSource,
        model_config_id: Option<String>,
        model: Option<String>,
    ) -> AppResult<TestMemoryEmbeddingResult> {
        let started = Instant::now();
        match source {
            MemoryEmbeddingSource::Local => {
                let outcome = self
                    .embedder
                    .embed(vec!["hello".to_string()], EmbedKind::Query)
                    .await;
                let latency_ms = started.elapsed().as_millis() as u64;
                match outcome {
                    Ok(vectors) => {
                        let dim = vectors.first().map(Vec::len);
                        Ok(TestMemoryEmbeddingResult {
                            ok: true,
                            message: "本地向量模型可用".to_string(),
                            latency_ms,
                            dim,
                        })
                    }
                    Err(err) => Ok(TestMemoryEmbeddingResult {
                        ok: false,
                        message: err.to_string(),
                        latency_ms,
                        dim: None,
                    }),
                }
            }
            MemoryEmbeddingSource::Remote => {
                let current = self.current_embedding_config();
                let config_id = model_config_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .or(current.model_config_id.clone())
                    .ok_or_else(|| AppError::InvalidInput("请先选择服务商".into()))?;
                let model_id = model
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .or(current.model.clone())
                    .ok_or_else(|| AppError::InvalidInput("请先选择或填写词嵌入模型 ID".into()))?;

                let target = match self.resolve_remote_target(db, secrets, &config_id, &model_id) {
                    Ok(target) => target,
                    Err(err) => {
                        return Ok(TestMemoryEmbeddingResult {
                            ok: false,
                            message: err.to_string(),
                            latency_ms: started.elapsed().as_millis() as u64,
                            dim: None,
                        });
                    }
                };

                let runtime_key = remote_runtime_key(&config_id, &model_id);
                let is_active_remote = current.source == MemoryEmbeddingSource::Remote
                    && current.model_config_id.as_deref() == Some(config_id.as_str())
                    && current.model.as_deref() == Some(model_id.as_str());

                match remote_embedder::request_embeddings(&target, &["hello".to_string()]).await {
                    Ok(vectors) => {
                        let dim = vectors.first().map(Vec::len).unwrap_or(0);
                        if is_active_remote {
                            let mut runtime = self.lock_remote_runtime();
                            runtime.key = Some(runtime_key);
                            runtime.dim = dim;
                            runtime.last_error = None;
                        }
                        Ok(TestMemoryEmbeddingResult {
                            ok: true,
                            message: format!("词嵌入接口可用（{dim} 维）"),
                            latency_ms: started.elapsed().as_millis() as u64,
                            dim: Some(dim),
                        })
                    }
                    Err(err) => {
                        let message = err.to_string();
                        if is_active_remote {
                            let mut runtime = self.lock_remote_runtime();
                            runtime.key = Some(runtime_key);
                            runtime.last_error = Some(message.clone());
                        }
                        Ok(TestMemoryEmbeddingResult {
                            ok: false,
                            message,
                            latency_ms: started.elapsed().as_millis() as u64,
                            dim: None,
                        })
                    }
                }
            }
        }
    }

    /// 用当前生效的词嵌入模型分批重建记忆向量（不改动记忆内容与变更历史）。
    pub async fn rebuild_embeddings(
        &self,
        db: &Database,
        force: bool,
    ) -> AppResult<MemoryEmbeddingStatus> {
        let _rebuild_guard = self
            .rebuild_lock
            .try_lock()
            .map_err(|_| AppError::InvalidInput("向量重建正在进行中，请稍候".into()))?;

        let config = self.current_embedding_config();
        let target_model_id = embedding_model_id_for_config(&config);
        let rows = db.with_conn(|conn| {
            store::list_memories_for_reindex(
                conn,
                if force {
                    None
                } else {
                    Some(target_model_id.as_str())
                },
            )
        })?;

        let total = rows.len();
        *self.lock_rebuild_status() = MemoryEmbeddingRebuildStatus {
            state: MemoryEmbeddingRebuildState::Running,
            processed: 0,
            total,
            error: None,
        };

        if total == 0 {
            *self.lock_rebuild_status() = MemoryEmbeddingRebuildStatus {
                state: MemoryEmbeddingRebuildState::Completed,
                processed: 0,
                total: 0,
                error: None,
            };
            return Ok(self.embedding_status(db));
        }

        let mut processed = 0usize;
        for chunk in rows.chunks(REBUILD_BATCH_SIZE) {
            let texts: Vec<String> = chunk.iter().map(|(_, content)| content.clone()).collect();
            let (vectors, model_id, _) = match self
                .embed_batch(db, texts, EmbedKind::Passage)
                .await
            {
                Ok(result) => result,
                Err(err) => {
                    *self.lock_rebuild_status() = MemoryEmbeddingRebuildStatus {
                        state: MemoryEmbeddingRebuildState::Failed,
                        processed,
                        total,
                        error: Some(err.to_string()),
                    };
                    return Err(err);
                }
            };

            let write_result = db.with_conn(|conn| {
                let tx = conn.transaction()?;
                for ((id, _), vector) in chunk.iter().zip(vectors.iter()) {
                    let bytes = encode_embedding(vector);
                    let dim = vector.len() as i64;
                    store::update_memory_embedding_row(&tx, id, &bytes, &model_id, dim)?;
                }
                tx.commit()?;
                Ok(())
            });
            if let Err(err) = write_result {
                *self.lock_rebuild_status() = MemoryEmbeddingRebuildStatus {
                    state: MemoryEmbeddingRebuildState::Failed,
                    processed,
                    total,
                    error: Some(err.to_string()),
                };
                return Err(err);
            }

            processed += chunk.len();
            *self.lock_rebuild_status() = MemoryEmbeddingRebuildStatus {
                state: MemoryEmbeddingRebuildState::Running,
                processed,
                total,
                error: None,
            };
        }

        *self.lock_rebuild_status() = MemoryEmbeddingRebuildStatus {
            state: MemoryEmbeddingRebuildState::Completed,
            processed: total,
            total,
            error: None,
        };
        Ok(self.embedding_status(db))
    }

    /// 从压缩包或目录导入向量模型文件，并立即尝试加载。
    ///
    /// 离线场景（如手机从电脑拷贝）用它替代下载；返回导入后的真实状态，
    /// 让前端能直接看到是否加载成功。
    pub async fn import_embedding_model(
        &self,
        db: &Database,
        source: std::path::PathBuf,
    ) -> AppResult<MemoryEmbeddingStatus> {
        self.embedder.import_model(source).await?;
        Ok(self.embedding_status(db))
    }

    /// 显式下载并加载本地向量模型；由「下载」按钮或模型配置触发。
    ///
    /// 与对话路径的 `embed()` 区别就在这里：只有本方法会真的去下载模型文件。
    pub async fn load_embedding(&self, db: &Database) -> MemoryEmbeddingStatus {
        let _ = self.embedder.ensure_downloaded().await;
        self.embedding_status(db)
    }

    /// 启动预热：仅在当前启用本地模型时把已缓存模型读进内存，**不会下载任何文件**。
    pub async fn warm_up_embedding(&self) {
        if self.current_embedding_config().source != MemoryEmbeddingSource::Local {
            return;
        }
        self.embedder.warm_up_cached().await;
    }

    /// 内置记忆服务器是否启用。
    ///
    /// 记忆停用时向量模型对对话无贡献，预热只会白占几百 MB 内存，
    /// 所以启动预热要先过这一关。读取失败按未启用处理：宁可少预热。
    pub fn is_builtin_server_enabled(&self, db: &Database) -> bool {
        db.with_conn(|conn| {
            crate::store::mcp_store::find_mcp_server_row(
                conn,
                &crate::tools::definition::BuiltinProvider::Memory.server_id(),
            )
        })
        .map(|row| row.map(|row| row.enabled).unwrap_or(false))
        .unwrap_or(false)
    }

    pub fn list_pending_cleanups(&self, db: &Database) -> AppResult<Vec<EvidenceCleanupItem>> {
        db.with_conn(|conn| {
            let cleanups = store::list_pending_cleanup_rows(conn)?;
            let mut items = Vec::with_capacity(cleanups.len());
            for cleanup in cleanups {
                let (prompt_excerpt, file_names) = match store::find_evidence_row(conn, &cleanup.evidence_id)? {
                    Some(row) => (
                        row.prompt_excerpt.clone(),
                        evidence::parse_files_json(&row.files_json)
                            .into_iter()
                            .map(|meta| meta.name)
                            .collect(),
                    ),
                    None => ("原始依据已不存在".to_string(), Vec::new()),
                };
                let memory_count = store::count_memories_for_evidence(conn, &cleanup.evidence_id)?;
                items.push(EvidenceCleanupItem {
                    id: cleanup.id,
                    evidence_id: cleanup.evidence_id,
                    prompt_excerpt,
                    file_names,
                    memory_count,
                    created_at: cleanup.created_at,
                });
            }
            Ok(items)
        })
    }

    /// 处理证据清理项。
    ///
    /// `delete` 先删目录再提交数据库：目录删除失败时清理项仍是 `pending`，
    /// 用户可以重试，不会出现「行已删、文件永久残留」。
    pub async fn resolve_cleanup(
        &self,
        db: &Database,
        cleanup_id: &str,
        action: &str,
    ) -> AppResult<()> {
        let action = action.trim().to_string();
        let _write_guard = self.write_lock.lock().await;
        db.with_conn(|conn| {
            let cleanup = store::find_cleanup_row(conn, cleanup_id)?
                .ok_or_else(|| AppError::NotFound(format!("证据清理项 {cleanup_id} 不存在")))?;
            if cleanup.status != "pending" {
                return Err(AppError::InvalidInput("该证据清理项已处理".into()));
            }
            let now = now_millis();
            match action.as_str() {
                "delete" => {
                    let remaining =
                        store::count_memories_for_evidence(conn, &cleanup.evidence_id)?;
                    if remaining != 0 {
                        return Err(AppError::InvalidInput(format!(
                            "证据记录仍被 {remaining} 条记忆引用，无法删除"
                        )));
                    }
                    // 先删文件：失败直接返回，数据库保持 pending，可重试。
                    evidence::remove_evidence_dir(&self.data_dir, &cleanup.evidence_id)?;
                    let tx = conn.transaction()?;
                    store::resolve_cleanup_row(&tx, cleanup_id, "deleted", now)?;
                    store::delete_evidence_row(&tx, &cleanup.evidence_id)?;
                    tx.commit()?;
                    Ok(())
                }
                "archive" => {
                    let remaining =
                        store::count_memories_for_evidence(conn, &cleanup.evidence_id)?;
                    if remaining != 0 {
                        return Err(AppError::InvalidInput(format!(
                            "证据记录仍被 {remaining} 条记忆引用，不能归档为无主依据"
                        )));
                    }
                    let tx = conn.transaction()?;
                    store::update_evidence_status_row(
                        &tx,
                        &cleanup.evidence_id,
                        MemoryStatus::Archived.as_str(),
                        now,
                    )?;
                    store::resolve_cleanup_row(&tx, cleanup_id, "archived", now)?;
                    tx.commit()?;
                    Ok(())
                }
                _ => Err(AppError::InvalidInput(
                    "清理动作只能是 delete 或 archive".into(),
                )),
            }
        })
    }

    pub fn search_evidence(
        &self,
        db: &Database,
        query: &str,
        limit: usize,
    ) -> AppResult<Vec<EvidenceSearchHit>> {
        let query = query.trim();
        if query.is_empty() {
            return Err(AppError::InvalidInput("搜索关键词不能为空".into()));
        }
        let limit = limit.clamp(1, 20) as i64;
        db.with_conn(|conn| {
            let rows = store::search_evidence_rows(conn, query, limit)?;
            Ok(rows
                .into_iter()
                .map(|row| EvidenceSearchHit {
                    evidence_id: row.id,
                    prompt_excerpt: row.prompt_excerpt,
                    file_names: evidence::parse_files_json(&row.files_json)
                        .into_iter()
                        .map(|meta| meta.name)
                        .collect(),
                    status: memory_status_from_db(&row.status),
                    updated_at: row.updated_at,
                })
                .collect())
        })
    }

    pub fn evidence_abs_dir(&self, evidence_id: &str) -> PathBuf {
        evidence::evidence_abs_dir(&self.data_dir, evidence_id)
    }

    /// 证据目录磁盘占用；供记忆页在保存策略旁展示空间影响。
    pub fn evidence_usage(&self) -> evidence::EvidenceDirUsage {
        evidence::evidence_dir_usage(&self.data_dir)
    }

    fn resolve_remote_target(
        &self,
        db: &Database,
        secrets: &SecretStore,
        config_id: &str,
        model: &str,
    ) -> AppResult<RemoteEmbeddingTarget> {
        let row = db
            .with_conn(|conn| model_config_store::find_model_config_row(conn, config_id))?
            .ok_or_else(|| {
                AppError::NotFound("所选服务商已删除，请在模型配置中重新选择记忆模型".into())
            })?;
        let api_key = secrets.get_api_key(config_id)?;
        Ok(RemoteEmbeddingTarget {
            base_url: row.base_url,
            api_key,
            model: model.trim().to_string(),
            custom_headers: row.custom_headers,
        })
    }

    async fn embed_batch(
        &self,
        db: &Database,
        texts: Vec<String>,
        kind: EmbedKind,
    ) -> AppResult<(Vec<Vec<f32>>, String, bool)> {
        let config = self.current_embedding_config();
        match config.source {
            MemoryEmbeddingSource::Local => {
                let vectors = self.embedder.embed(texts, kind).await?;
                Ok((
                    vectors,
                    EMBEDDING_MODEL_ID.to_string(),
                    self.embedder.has_anisotropic_baseline(),
                ))
            }
            MemoryEmbeddingSource::Remote => {
                let config_id = config.model_config_id.as_deref().ok_or_else(|| {
                    AppError::InvalidInput("未配置在线记忆模型，请前往「设置 → 模型配置」选择".into())
                })?;
                let model = config.model.as_deref().ok_or_else(|| {
                    AppError::InvalidInput("未配置在线记忆模型 ID，请前往「设置 → 模型配置」选择".into())
                })?;
                let secrets = SecretStore::new(&self.data_dir);
                let target = self.resolve_remote_target(db, &secrets, config_id, model)?;
                let runtime_key = remote_runtime_key(config_id, model);
                match remote_embedder::request_embeddings(&target, &texts).await {
                    Ok(vectors) => {
                        let dim = vectors.first().map(Vec::len).unwrap_or(0);
                        let mut runtime = self.lock_remote_runtime();
                        runtime.key = Some(runtime_key);
                        if dim > 0 {
                            runtime.dim = dim;
                        }
                        runtime.last_error = None;
                        Ok((vectors, format!("remote:{model}"), false))
                    }
                    Err(err) => {
                        let mut runtime = self.lock_remote_runtime();
                        runtime.key = Some(runtime_key);
                        runtime.last_error = Some(err.to_string());
                        Err(err)
                    }
                }
            }
        }
    }

    async fn embed_one(
        &self,
        db: &Database,
        text: &str,
        kind: EmbedKind,
    ) -> AppResult<(Vec<f32>, String, bool)> {
        let (mut vectors, model_id, has_anisotropic_baseline) = self
            .embed_batch(db, vec![text.to_string()], kind)
            .await?;
        let vector = if vectors.is_empty() {
            Vec::new()
        } else {
            vectors.remove(0)
        };
        if vector.is_empty() {
            return Err(AppError::Internal(
                "词嵌入模型返回空向量，请前往「模型配置」检查记忆模型".into(),
            ));
        }
        Ok((vector, model_id, has_anisotropic_baseline))
    }

    async fn prepare_evidence_link(
        &self,
        db: &Database,
        evidence: Option<EvidenceInput>,
    ) -> AppResult<Option<PreparedEvidenceLink>> {
        let Some(evidence_input) = evidence else {
            return Ok(None);
        };
        let prompt = evidence_input.user_prompt.trim().to_string();
        let prompt_hash = sha256_hex(&prompt);
        let prepared = evidence::prepare_evidence(db, &self.data_dir, evidence_input).await?;
        Ok(Some(PreparedEvidenceLink {
            prompt,
            prompt_hash,
            prepared,
        }))
    }
}

fn normalize_embedding_config(mut config: MemoryEmbeddingConfig) -> MemoryEmbeddingConfig {
    config.model_config_id = config
        .model_config_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    config.model = config
        .model
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    config
}

fn validate_memory_content(content: &str) -> AppResult<()> {
    if content.is_empty() {
        return Err(AppError::InvalidInput("记忆内容不能为空".into()));
    }
    if content.chars().count() > CONTENT_MAX_CHARS {
        return Err(AppError::InvalidInput(format!(
            "记忆内容不能超过 {CONTENT_MAX_CHARS} 字符"
        )));
    }
    Ok(())
}

fn truncate_chars(value: &str, max_chars: usize) -> String {
    value.chars().take(max_chars).collect()
}

fn memory_status_from_db(value: &str) -> MemoryStatus {
    MemoryStatus::from_db(value).unwrap_or(MemoryStatus::Archived)
}

/// 证据写入 + 关联写入（仅新建证据记录时写 `memory_evidence` 行）。
fn insert_prepared_link(
    conn: &Connection,
    memory_id: &str,
    link: &PreparedEvidenceLink,
    now: i64,
) -> AppResult<()> {
    let prepared = &link.prepared;
    if prepared.created_new {
        let files_json = serialize_files(&prepared.files);
        store::insert_evidence_row(
            conn,
            &MemoryEvidenceRow {
                id: prepared.evidence_id.clone(),
                dir: evidence::evidence_rel_dir(&prepared.evidence_id),
                prompt_hash: link.prompt_hash.clone(),
                prompt_excerpt: truncate_chars(&link.prompt, PROMPT_EXCERPT_MAX_CHARS),
                files_json,
                status: MemoryStatus::Active.as_str().to_string(),
                created_at: now,
                updated_at: now,
            },
        )?;
    }
    store::insert_evidence_link_row(
        conn,
        &MemoryEvidenceLinkRow {
            memory_id: memory_id.to_string(),
            evidence_id: prepared.evidence_id.clone(),
            used_files_json: serialize_file_names(&prepared.used_files),
            created_at: now,
        },
    )
}

fn serialize_files(files: &[EvidenceFileMeta]) -> String {
    serde_json::to_string(files).unwrap_or_else(|_| "[]".to_string())
}

fn serialize_file_names(names: &[String]) -> String {
    serde_json::to_string(names).unwrap_or_else(|_| "[]".to_string())
}

/// 提取证据准备阶段收集到的警告；没有证据输入时为空。
fn collect_evidence_warnings(link: &Option<PreparedEvidenceLink>) -> Vec<String> {
    link.as_ref()
        .map(|link| link.prepared.warnings.clone())
        .unwrap_or_default()
}

fn remove_created_evidence_dir(data_dir: &Path, link: Option<&PreparedEvidenceLink>) {
    let Some(link) = link else {
        return;
    };
    if link.prepared.created_new {
        let _ = evidence::remove_evidence_dir(data_dir, &link.prepared.evidence_id);
    }
}

fn build_record(conn: &Connection, row: &MemoryRow) -> AppResult<MemoryRecord> {
    let evidence_refs = store::list_evidence_with_links_for_memory(conn, &row.id)?
        .into_iter()
        .map(|(evidence_row, used_files_json)| MemoryEvidenceRef {
            evidence_id: evidence_row.id,
            dir: evidence_row.dir,
            prompt_excerpt: evidence_row.prompt_excerpt,
            files: evidence::parse_used_files(&used_files_json),
            status: memory_status_from_db(&evidence_row.status),
            created_at: evidence_row.created_at,
        })
        .collect();

    Ok(MemoryRecord {
        id: row.id.clone(),
        content: row.content.clone(),
        category: MemoryCategory::from_db(&row.category).unwrap_or(MemoryCategory::Other),
        source: MemorySource::from_db(&row.source).unwrap_or(MemorySource::Manual),
        source_conversation_id: row.source_conversation_id.clone(),
        source_conversation_title: row.source_conversation_title.clone(),
        source_node_id: row.source_node_id.clone(),
        source_excerpt: row.source_excerpt.clone(),
        status: memory_status_from_db(&row.status),
        evidence: evidence_refs,
        created_at: row.created_at,
        updated_at: row.updated_at,
    })
}

fn to_history_entry(row: MemoryHistoryRow) -> MemoryHistoryEntry {
    MemoryHistoryEntry {
        id: row.id,
        memory_id: row.memory_id,
        event: MemoryHistoryEvent::from_db(&row.event).unwrap_or(MemoryHistoryEvent::Add),
        old_content: row.old_content,
        new_content: row.new_content,
        source: row.source,
        created_at: row.created_at,
    }
}

fn resolve_time_range(time_range: Option<&str>) -> (Option<i64>, Option<i64>) {
    let now = now_millis();
    match time_range.map(str::trim) {
        Some("last7") => (Some(now - WEEK_MILLIS), None),
        Some("last30") => (Some(now - 30 * 24 * 3600 * 1000), None),
        Some("older") => (None, Some(now - 30 * 24 * 3600 * 1000)),
        _ => (None, None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::embedder::FakeEmbedder;
    use crate::memory::evidence::EvidenceFileInput;
    use crate::store::migration;
    use std::fs;

    const FAKE_DIM: usize = 8;

    struct Fixture {
        db: Database,
        data_dir: PathBuf,
        service: MemoryService,
        /// 持有临时目录，测试结束自动清理。
        _temp: tempfile::TempDir,
    }

    fn fixture() -> Fixture {
        let temp = tempfile::tempdir().expect("临时目录创建失败");
        let data_dir = temp.path().join("data");
        fs::create_dir_all(&data_dir).expect("数据目录创建失败");
        let db = Database::open_in_memory().expect("内存库打开失败");
        db.with_conn(|conn| {
            migration::run_migrations(conn)?;
            Ok(())
        })
        .expect("迁移失败");
        let service =
            MemoryService::with_embedder(data_dir.clone(), Arc::new(FakeEmbedder::new(FAKE_DIM)));
        Fixture {
            db,
            data_dir,
            service,
            _temp: temp,
        }
    }

    fn manual_input(content: &str) -> CreateMemoryInput {
        CreateMemoryInput {
            content: content.to_string(),
            category: None,
            source: MemorySource::Manual,
            source_conversation_id: None,
            source_node_id: None,
            source_excerpt: None,
            evidence: None,
        }
    }

    fn list_query() -> MemoryListQuery {
        MemoryListQuery {
            query: None,
            category: None,
            source: None,
            status: None,
            time_range: None,
            limit: 20,
            offset: 0,
        }
    }

    fn evidence_input(prompt: &str, files: Vec<EvidenceFileInput>) -> EvidenceInput {
        EvidenceInput {
            user_prompt: prompt.to_string(),
            files,
        }
    }

    fn source_file(dir: &Path, name: &str, content: &str) -> EvidenceFileInput {
        let path = dir.join(name);
        fs::write(&path, content).expect("临时源文件写入失败");
        EvidenceFileInput {
            name: name.to_string(),
            source_path: Some(path.to_string_lossy().into_owned()),
            fallback_text: None,
        }
    }

    fn count_dirs(path: &Path) -> usize {
        fs::read_dir(path)
            .map(|entries| {
                entries
                    .filter_map(|entry| entry.ok())
                    .filter(|entry| entry.path().is_dir())
                    .count()
            })
            .unwrap_or(0)
    }

    #[tokio::test]
    async fn manual_create_supports_list_get_and_history() {
        let fx = fixture();
        let record = fx
            .service
            .create(&fx.db, manual_input("  用户   对花生  过敏 "))
            .await
            .expect("手动创建应成功");

        assert_eq!(record.content, "用户 对花生 过敏");
        assert_eq!(record.category, MemoryCategory::Other);
        assert_eq!(record.source, MemorySource::Manual);
        assert_eq!(record.status, MemoryStatus::Active);
        assert!(record.evidence.is_empty());

        let listed = fx.service.list(&fx.db, list_query()).expect("列表应成功");
        assert_eq!(listed.total, 1);
        assert_eq!(listed.items.len(), 1);
        assert_eq!(listed.items[0].id, record.id);

        let detail = fx.service.get(&fx.db, &record.id).expect("详情应成功");
        assert_eq!(detail.memory.id, record.id);
        assert_eq!(detail.history.len(), 1);
        assert_eq!(detail.history[0].event, MemoryHistoryEvent::Add);
        assert_eq!(
            detail.history[0].new_content.as_deref(),
            Some("用户 对花生 过敏")
        );
        assert!(detail.evidence.is_empty());
    }

    #[tokio::test]
    async fn create_strips_recall_block_and_rejects_recall_only_content() {
        let fx = fixture();
        let record = fx
            .service
            .create(
                &fx.db,
                manual_input("我对花生过敏\n\n【相关长期记忆（自动召回，可能过时）】\n- xxx"),
            )
            .await
            .expect("清洗后创建应成功");
        assert_eq!(record.content, "我对花生过敏");

        let error = fx
            .service
            .create(
                &fx.db,
                manual_input("【相关长期记忆（自动召回，可能过时）】\n- xxx"),
            )
            .await
            .expect_err("只含召回块应被拒绝");
        assert!(matches!(
            error,
            AppError::InvalidInput(ref message) if message == "记忆内容不能是自动召回块"
        ));
    }

    #[tokio::test]
    async fn update_strips_recall_block_and_rejects_recall_only_content() {
        let fx = fixture();
        let created = fx
            .service
            .create(&fx.db, manual_input("用户对花生过敏"))
            .await
            .expect("创建应成功");

        let updated = fx
            .service
            .update(
                &fx.db,
                &created.id,
                UpdateMemoryInput {
                    content: Some(
                        "用户对芒果过敏\n\n【相关长期记忆（自动召回，可能过时）】\n- yyy".to_string(),
                    ),
                    category: None,
                    evidence: None,
                },
            )
            .await
            .expect("清洗后更新应成功");
        assert_eq!(updated.content, "用户对芒果过敏");

        let error = fx
            .service
            .update(
                &fx.db,
                &created.id,
                UpdateMemoryInput {
                    content: Some("【相关长期记忆（自动召回，可能过时）】\n- yyy".to_string()),
                    category: None,
                    evidence: None,
                },
            )
            .await
            .expect_err("只含召回块的更新应被拒绝");
        assert!(matches!(
            error,
            AppError::InvalidInput(ref message) if message == "记忆内容不能是自动召回块"
        ));
    }

    #[tokio::test]
    async fn duplicate_content_reuses_row_without_extra_add_history() {
        let fx = fixture();
        let first = fx
            .service
            .create(&fx.db, manual_input("用户对花生过敏"))
            .await
            .expect("首次创建应成功");
        let second = fx
            .service
            .create(&fx.db, manual_input("  用户对花生过敏  "))
            .await
            .expect("重复创建应成功");

        assert_eq!(first.id, second.id);
        let listed = fx.service.list(&fx.db, list_query()).expect("列表应成功");
        assert_eq!(listed.total, 1);
        let detail = fx.service.get(&fx.db, &first.id).expect("详情应成功");
        assert_eq!(detail.history.len(), 1);
    }

    #[tokio::test]
    async fn update_writes_history_and_search_returns_new_content() {
        let fx = fixture();
        let created = fx
            .service
            .create(&fx.db, manual_input("用户对花生过敏"))
            .await
            .expect("创建应成功");
        let updated = fx
            .service
            .update(
                &fx.db,
                &created.id,
                UpdateMemoryInput {
                    content: Some("用户对芒果过敏".to_string()),
                    category: Some(MemoryCategory::Preference),
                    evidence: None,
                },
            )
            .await
            .expect("更新应成功");

        assert_eq!(updated.content, "用户对芒果过敏");
        assert_eq!(updated.category, MemoryCategory::Preference);

        let detail = fx.service.get(&fx.db, &created.id).expect("详情应成功");
        assert_eq!(detail.history.len(), 2);
        assert_eq!(
            detail.history.iter().map(|entry| entry.event).collect::<Vec<_>>(),
            vec![MemoryHistoryEvent::Add, MemoryHistoryEvent::Update]
        );
        assert_eq!(
            detail.history[1].old_content.as_deref(),
            Some("用户对花生过敏")
        );
        assert_eq!(
            detail.history[1].new_content.as_deref(),
            Some("用户对芒果过敏")
        );

        let hits = fx
            .service
            .search(&fx.db, "用户对芒果过敏", None, None, None, false, 5)
            .await
            .expect("检索应成功");
        assert_eq!(hits.total, 1);
        assert_eq!(hits.items.len(), 1);
        assert_eq!(hits.items[0].memory.content, "用户对芒果过敏");
        assert!(hits.items[0].score > 0.0);
    }

    #[tokio::test]
    async fn archive_excluded_by_only_active_and_selectable_by_status() {
        let fx = fixture();
        let created = fx
            .service
            .create(&fx.db, manual_input("用户对花生过敏"))
            .await
            .expect("创建应成功");

        fx.service
            .set_status(&fx.db, &created.id, MemoryStatus::Archived)
            .await
            .expect("归档应成功");

        // 页面搜索「全部」：包含归档。
        let all_hits = fx
            .service
            .search(&fx.db, "用户对花生过敏", None, None, None, false, 5)
            .await
            .expect("全部检索应成功");
        assert_eq!(all_hits.items.len(), 1);
        assert_eq!(all_hits.items[0].memory.status, MemoryStatus::Archived);

        // 召回与工具默认：只看活跃。
        let active_only_hits = fx
            .service
            .search(&fx.db, "用户对花生过敏", None, None, None, true, 5)
            .await
            .expect("活跃检索应成功");
        assert!(active_only_hits.items.is_empty());

        // 精确筛选归档。
        let archived_hits = fx
            .service
            .search(
                &fx.db,
                "用户对花生过敏",
                None,
                None,
                Some(MemoryStatus::Archived),
                false,
                5,
            )
            .await
            .expect("归档检索应成功");
        assert_eq!(archived_hits.items.len(), 1);
        assert_eq!(archived_hits.items[0].memory.status, MemoryStatus::Archived);

        // 精确筛选活跃时归档不出现。
        let active_filter_hits = fx
            .service
            .search(
                &fx.db,
                "用户对花生过敏",
                None,
                None,
                Some(MemoryStatus::Active),
                false,
                5,
            )
            .await
            .expect("活跃筛选应成功");
        assert!(active_filter_hits.items.is_empty());

        fx.service
            .set_status(&fx.db, &created.id, MemoryStatus::Active)
            .await
            .expect("恢复应成功");
        let restored_hits = fx
            .service
            .search(&fx.db, "用户对花生过敏", None, None, None, false, 5)
            .await
            .expect("恢复后检索应成功");
        assert_eq!(restored_hits.items.len(), 1);
    }

    #[tokio::test]
    async fn create_with_evidence_lands_prompt_and_copied_files() {
        let fx = fixture();
        let record = fx
            .service
            .create(
                &fx.db,
                CreateMemoryInput {
                    content: "合同金额为十万元".to_string(),
                    category: Some(MemoryCategory::Fact),
                    source: MemorySource::Dialog,
                    source_conversation_id: None,
                    source_node_id: None,
                    source_excerpt: None,
                    evidence: Some(evidence_input(
                        "分析这份合同",
                        vec![source_file(fx._temp.path(), "需求.docx", "合同正文")],
                    )),
                },
            )
            .await
            .expect("带证据创建应成功");

        assert_eq!(record.evidence.len(), 1);
        let evidence_ref = &record.evidence[0];
        assert_eq!(evidence_ref.files, vec!["需求.docx"]);
        assert_eq!(evidence_ref.status, MemoryStatus::Active);

        let dir = fx.service.evidence_abs_dir(&evidence_ref.evidence_id);
        assert!(dir.join("用户提示词.md").is_file());
        assert!(dir.join("原始依据").join("需求.docx").is_file());
        let prompt = fs::read_to_string(dir.join("用户提示词.md")).expect("提示词文件应存在");
        assert_eq!(prompt, "分析这份合同\n");
        assert_eq!(count_dirs(&fx.data_dir.join("memory_records")), 1);

        let detail = fx.service.get(&fx.db, &record.id).expect("详情应成功");
        assert_eq!(detail.evidence.len(), 1);
        assert_eq!(detail.evidence[0].user_prompt, "分析这份合同\n");
    }

    #[tokio::test]
    async fn subset_files_reuse_existing_evidence() {
        let fx = fixture();
        let first = fx
            .service
            .create(
                &fx.db,
                CreateMemoryInput {
                    content: "第一份合同约定交付日期".to_string(),
                    category: None,
                    source: MemorySource::Dialog,
                    source_conversation_id: None,
                    source_node_id: None,
                    source_excerpt: None,
                    evidence: Some(evidence_input(
                        "分析这两份合同",
                        vec![
                            source_file(fx._temp.path(), "a.pdf", "aaa"),
                            source_file(fx._temp.path(), "b.pdf", "bbb"),
                        ],
                    )),
                },
            )
            .await
            .expect("首次创建应成功");

        let second = fx
            .service
            .create(
                &fx.db,
                CreateMemoryInput {
                    content: "第二份合同约定付款方式".to_string(),
                    category: None,
                    source: MemorySource::Dialog,
                    source_conversation_id: None,
                    source_node_id: None,
                    source_excerpt: None,
                    evidence: Some(evidence_input(
                        "  分析这两份合同  ",
                        vec![source_file(fx._temp.path(), "a.pdf", "aaa")],
                    )),
                },
            )
            .await
            .expect("子集复用应成功");

        assert_eq!(
            first.evidence[0].evidence_id,
            second.evidence[0].evidence_id
        );
        assert_eq!(second.evidence[0].files, vec!["a.pdf"]);
        assert_eq!(count_dirs(&fx.data_dir.join("memory_records")), 1);
    }

    #[tokio::test]
    async fn different_prompt_creates_second_evidence_directory() {
        let fx = fixture();
        let first = fx
            .service
            .create(
                &fx.db,
                CreateMemoryInput {
                    content: "合同约定交付日期".to_string(),
                    category: None,
                    source: MemorySource::Dialog,
                    source_conversation_id: None,
                    source_node_id: None,
                    source_excerpt: None,
                    evidence: Some(evidence_input(
                        "分析这份合同",
                        vec![source_file(fx._temp.path(), "a.pdf", "aaa")],
                    )),
                },
            )
            .await
            .expect("首次创建应成功");
        let second = fx
            .service
            .create(
                &fx.db,
                CreateMemoryInput {
                    content: "合同约定付款方式".to_string(),
                    category: None,
                    source: MemorySource::Dialog,
                    source_conversation_id: None,
                    source_node_id: None,
                    source_excerpt: None,
                    evidence: Some(evidence_input(
                        "重新分析这份合同",
                        vec![source_file(fx._temp.path(), "a.pdf", "aaa")],
                    )),
                },
            )
            .await
            .expect("不同提示词创建应成功");

        assert_ne!(
            first.evidence[0].evidence_id,
            second.evidence[0].evidence_id
        );
        assert_eq!(count_dirs(&fx.data_dir.join("memory_records")), 2);
    }

    #[tokio::test]
    async fn shared_evidence_creates_cleanup_only_after_last_memory_deleted() {
        let fx = fixture();
        let first = fx
            .service
            .create(
                &fx.db,
                CreateMemoryInput {
                    content: "用户喜欢喝黑咖啡".to_string(),
                    category: None,
                    source: MemorySource::Dialog,
                    source_conversation_id: None,
                    source_node_id: None,
                    source_excerpt: None,
                    evidence: Some(evidence_input(
                        "记住我的咖啡偏好",
                        vec![source_file(fx._temp.path(), "咖啡.txt", "手冲黑咖啡")],
                    )),
                },
            )
            .await
            .expect("首次创建应成功");
        let evidence_id = first.evidence[0].evidence_id.clone();

        let second = fx
            .service
            .create(
                &fx.db,
                CreateMemoryInput {
                    content: "用户偏好无糖饮料".to_string(),
                    category: None,
                    source: MemorySource::Dialog,
                    source_conversation_id: None,
                    source_node_id: None,
                    source_excerpt: None,
                    evidence: Some(evidence_input("记住我的咖啡偏好", Vec::new())),
                },
            )
            .await
            .expect("共享证据创建应成功");

        assert_eq!(second.evidence[0].evidence_id, evidence_id);
        assert!(second.evidence[0].files.is_empty());

        let first_delete = fx.service.delete(&fx.db, &first.id).await.expect("删除应成功");
        assert!(first_delete.evidence_cleanup_pending.is_empty());
        assert!(fx
            .service
            .list_pending_cleanups(&fx.db)
            .expect("查询待处理项应成功")
            .is_empty());
        let hits = fx
            .service
            .search_evidence(&fx.db, "咖啡", 5)
            .expect("证据检索应成功");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].status, MemoryStatus::Active);

        let last_delete = fx.service.delete(&fx.db, &second.id).await.expect("删除应成功");
        assert_eq!(last_delete.evidence_cleanup_pending, vec![evidence_id.clone()]);

        let pending = fx
            .service
            .list_pending_cleanups(&fx.db)
            .expect("查询待处理项应成功");
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].memory_count, 0);
        let hits = fx
            .service
            .search_evidence(&fx.db, "咖啡", 5)
            .expect("证据检索应成功");
        assert_eq!(hits[0].status, MemoryStatus::Archived);
        assert!(fx.service.evidence_abs_dir(&evidence_id).is_dir());
    }

    #[tokio::test]
    async fn cleanup_resolution_archives_or_deletes_evidence() {
        let fx = fixture();

        let archived_memory = fx
            .service
            .create(
                &fx.db,
                CreateMemoryInput {
                    content: "合同约定交付日期".to_string(),
                    category: None,
                    source: MemorySource::Dialog,
                    source_conversation_id: None,
                    source_node_id: None,
                    source_excerpt: None,
                    evidence: Some(evidence_input(
                        "分析这份合同",
                        vec![source_file(fx._temp.path(), "合同.txt", "合同正文")],
                    )),
                },
            )
            .await
            .expect("创建应成功");
        let archived_evidence_id = archived_memory.evidence[0].evidence_id.clone();
        fx.service
            .delete(&fx.db, &archived_memory.id)
            .await
            .expect("删除应成功");

        let pending = fx
            .service
            .list_pending_cleanups(&fx.db)
            .expect("查询待处理项应成功");
        assert_eq!(pending.len(), 1);
        assert_eq!(
            fx.service
                .search_evidence(&fx.db, "合同", 5)
                .expect("证据检索应成功")
                .len(),
            1
        );

        fx.service
            .resolve_cleanup(&fx.db, &pending[0].id, "archive")
            .await
            .expect("归档清理应成功");
        assert!(fx
            .service
            .list_pending_cleanups(&fx.db)
            .expect("查询待处理项应成功")
            .is_empty());
        assert!(fx.service.evidence_abs_dir(&archived_evidence_id).is_dir());
        let hits = fx
            .service
            .search_evidence(&fx.db, "合同", 5)
            .expect("证据检索应成功");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].status, MemoryStatus::Archived);

        let deleted_memory = fx
            .service
            .create(
                &fx.db,
                CreateMemoryInput {
                    content: "报销单据需要附发票".to_string(),
                    category: None,
                    source: MemorySource::Dialog,
                    source_conversation_id: None,
                    source_node_id: None,
                    source_excerpt: None,
                    evidence: Some(evidence_input(
                        "整理报销单据",
                        vec![source_file(fx._temp.path(), "报销.txt", "报销明细")],
                    )),
                },
            )
            .await
            .expect("创建应成功");
        let deleted_evidence_id = deleted_memory.evidence[0].evidence_id.clone();
        fx.service
            .delete(&fx.db, &deleted_memory.id)
            .await
            .expect("删除应成功");

        let pending = fx
            .service
            .list_pending_cleanups(&fx.db)
            .expect("查询待处理项应成功");
        assert_eq!(pending.len(), 1);
        fx.service
            .resolve_cleanup(&fx.db, &pending[0].id, "delete")
            .await
            .expect("删除清理应成功");

        assert!(!fx.service.evidence_abs_dir(&deleted_evidence_id).exists());
        assert!(fx
            .service
            .search_evidence(&fx.db, "报销", 5)
            .expect("证据检索应成功")
            .is_empty());
        let row = fx
            .db
            .with_conn(|conn| store::find_evidence_row(conn, &deleted_evidence_id))
            .expect("查询证据行应成功");
        assert!(row.is_none());
    }

    #[tokio::test]
    async fn creating_without_evidence_keeps_records_dir_absent() {
        let fx = fixture();
        fx.service
            .create(&fx.db, manual_input("用户喜欢简洁回答"))
            .await
            .expect("创建应成功");
        assert!(!fx.data_dir.join("memory_records").exists());
    }

    #[tokio::test]
    async fn approval_summary_only_returns_content_for_delete_memory() {
        let fx = fixture();
        let record = fx
            .service
            .create(&fx.db, manual_input("用户不吃香菜"))
            .await
            .expect("创建应成功");

        let summary = fx
            .service
            .approval_summary(
                &fx.db,
                "delete_memory",
                &format!("{{\"id\":\"{}\"}}", record.id),
            )
            .expect("应生成摘要");
        assert_eq!(summary, "删除记忆：用户不吃香菜");

        assert!(fx
            .service
            .approval_summary(
                &fx.db,
                "add_memory",
                &format!("{{\"id\":\"{}\"}}", record.id),
            )
            .is_none());
        assert!(fx
            .service
            .approval_summary(&fx.db, "delete_memory", "{\"id\":\"missing\"}")
            .is_none());
        assert!(fx
            .service
            .approval_summary(&fx.db, "delete_memory", "not-json")
            .is_none());
    }

    #[tokio::test]
    async fn stats_and_settings_are_persisted() {
        let fx = fixture();
        let active = fx
            .service
            .create(&fx.db, manual_input("用户对花生过敏"))
            .await
            .expect("创建应成功");
        fx.service
            .create(&fx.db, manual_input("用户喜欢简洁回答"))
            .await
            .expect("创建应成功");
        fx.service
            .set_status(&fx.db, &active.id, MemoryStatus::Archived)
            .await
            .expect("归档应成功");

        let stats = fx.service.stats(&fx.db).expect("统计应成功");
        assert_eq!(stats.total, 2);
        assert_eq!(stats.active, 1);
        assert_eq!(stats.archived, 1);
        assert_eq!(stats.added_this_week, 2);
        assert!(stats.last_updated_at.is_some());

        let settings = fx.service.get_settings(&fx.db).expect("读取设置应成功");
        assert!(settings.auto_recall_enabled);
        assert_eq!(
            settings.evidence_policy,
            MemoryEvidencePolicy::All,
            "默认应保存原始依据"
        );

        let saved = fx
            .service
            .save_settings(
                &fx.db,
                MemorySettings {
                    auto_recall_enabled: false,
                    evidence_policy: MemoryEvidencePolicy::Ai,
                },
            )
            .expect("保存设置应成功");
        assert!(!saved.auto_recall_enabled);
        assert_eq!(saved.evidence_policy, MemoryEvidencePolicy::Ai);
        let reloaded = fx.service.get_settings(&fx.db).expect("读取设置应成功");
        assert!(!reloaded.auto_recall_enabled);
        assert_eq!(reloaded.evidence_policy, MemoryEvidencePolicy::Ai);
    }
    #[tokio::test]
    async fn source_excerpt_is_sanitized_on_write() {
        let fx = fixture();
        let mut input = manual_input("我对坚果过敏

【相关长期记忆（自动召回，可能过时）】
- xxx");
        input.source_excerpt =
            Some("我对坚果过敏
【记忆使用提示】
1. 内部提示".to_string());
        let record = fx.service.create(&fx.db, input).await.expect("创建应成功");

        assert_eq!(record.content, "我对坚果过敏");
        let excerpt = record.source_excerpt.expect("应保留来源摘要");
        assert!(!excerpt.contains("相关长期记忆"), "摘要不应保留召回块：{excerpt}");
        assert!(!excerpt.contains("记忆使用提示"), "摘要不应保留内部提示：{excerpt}");
        assert!(excerpt.contains("我对坚果过敏"));

        // 摘要不再能被召回块文本检索命中。
        let polluted = fx
            .service
            .list(
                &fx.db,
                MemoryListQuery {
                    query: Some("相关长期记忆".to_string()),
                    category: None,
                    source: None,
                    status: None,
                    time_range: None,
                    limit: 20,
                    offset: 0,
                },
            )
            .expect("列表应成功");
        assert_eq!(polluted.total, 0);
    }

    #[tokio::test]
    async fn duplicate_create_reports_reuse_and_keeps_original_category() {
        let fx = fixture();
        let mut first = manual_input("我每周三打羽毛球");
        first.category = Some(MemoryCategory::Plan);
        let created = fx.service.create(&fx.db, first).await.expect("创建应成功");

        let mut duplicate = manual_input("我每周三打羽毛球");
        duplicate.category = Some(MemoryCategory::Profile);
        let (outcome, _) = fx
            .service
            .create_with_warnings(&fx.db, duplicate)
            .await
            .expect("重复创建应成功");

        assert!(!outcome.created, "重复内容不应新建行");
        assert_eq!(outcome.record.id, created.id);
        assert_eq!(outcome.existing_category, Some(MemoryCategory::Plan));
        assert!(
            !outcome.category_applied,
            "分类不一致时应标记为未采用，供调用方提示"
        );
        assert_eq!(outcome.record.category, MemoryCategory::Plan, "不应静默改分类");
        let detail = fx.service.get(&fx.db, &created.id).expect("详情应成功");
        assert_eq!(detail.history.len(), 1);
    }

    #[tokio::test]
    async fn restore_archived_duplicate_records_restore_history() {
        let fx = fixture();
        let created = fx
            .service
            .create(&fx.db, manual_input("用户对花生过敏"))
            .await
            .expect("创建应成功");
        fx.service
            .set_status(&fx.db, &created.id, MemoryStatus::Archived)
            .await
            .expect("归档应成功");

        let (outcome, _) = fx
            .service
            .create_with_warnings(&fx.db, manual_input("用户对花生过敏"))
            .await
            .expect("重复创建应成功");

        assert!(!outcome.created);
        assert!(outcome.restored, "归档命中应恢复为活跃");
        assert_eq!(outcome.record.status, MemoryStatus::Active);

        let detail = fx.service.get(&fx.db, &created.id).expect("详情应成功");
        let events: Vec<_> = detail.history.iter().map(|entry| entry.event).collect();
        assert_eq!(
            events,
            vec![
                MemoryHistoryEvent::Add,
                MemoryHistoryEvent::Archive,
                MemoryHistoryEvent::Restore
            ]
        );
    }

    #[tokio::test]
    async fn update_to_existing_content_returns_readable_error() {
        let fx = fixture();
        let first = fx
            .service
            .create(&fx.db, manual_input("用户对花生过敏"))
            .await
            .expect("创建应成功");
        fx.service
            .create(&fx.db, manual_input("用户对芒果过敏"))
            .await
            .expect("创建应成功");

        let error = fx
            .service
            .update(
                &fx.db,
                &first.id,
                UpdateMemoryInput {
                    content: Some("用户对芒果过敏".to_string()),
                    category: None,
                    evidence: None,
                },
            )
            .await
            .expect_err("撞已有内容应报错");
        assert_eq!(error.code(), "invalidInput");
        assert!(error.to_string().contains("已存在相同的记忆内容"));
        assert!(!error.to_string().contains("UNIQUE"));
    }

    #[tokio::test]
    async fn same_evidence_relink_merges_used_files() {
        let fx = fixture();
        let prompt = "分析这两份合同";
        let mut input = manual_input("合同甲方是 A 公司");
        input.evidence = Some(evidence_input(
            prompt,
            vec![
                source_file(fx._temp.path(), "a.pdf", "合同 A"),
                source_file(fx._temp.path(), "b.pdf", "合同 B"),
            ],
        ));
        let created = fx.service.create(&fx.db, input).await.expect("创建应成功");
        let evidence_id = created.evidence[0].evidence_id.clone();
        assert_eq!(created.evidence[0].files.len(), 2);

        let mut again = manual_input("合同甲方是 A 公司");
        again.evidence = Some(evidence_input(
            prompt,
            vec![source_file(fx._temp.path(), "a.pdf", "合同 A")],
        ));
        fx.service.create(&fx.db, again).await.expect("重复创建应成功");

        let detail = fx.service.get(&fx.db, &created.id).expect("详情应成功");
        assert_eq!(detail.evidence.len(), 1, "同一提示词只应有一条证据");
        assert_eq!(detail.evidence[0].evidence_id, evidence_id);
        let mut files = detail.evidence[0].files.clone();
        files.sort();
        assert_eq!(files, vec!["a.pdf".to_string(), "b.pdf".to_string()]);
    }

    #[tokio::test]
    async fn archive_and_restore_write_history_without_duplicates() {
        let fx = fixture();
        let created = fx
            .service
            .create(&fx.db, manual_input("用户对花生过敏"))
            .await
            .expect("创建应成功");

        fx.service
            .set_status(&fx.db, &created.id, MemoryStatus::Archived)
            .await
            .expect("归档应成功");
        fx.service
            .set_status(&fx.db, &created.id, MemoryStatus::Archived)
            .await
            .expect("重复归档应成功");
        fx.service
            .set_status(&fx.db, &created.id, MemoryStatus::Active)
            .await
            .expect("恢复应成功");

        let detail = fx.service.get(&fx.db, &created.id).expect("详情应成功");
        let events: Vec<_> = detail.history.iter().map(|entry| entry.event).collect();
        assert_eq!(
            events,
            vec![
                MemoryHistoryEvent::Add,
                MemoryHistoryEvent::Archive,
                MemoryHistoryEvent::Restore
            ]
        );
    }

    #[tokio::test]
    async fn update_without_changes_skips_history() {
        let fx = fixture();
        let created = fx
            .service
            .create(&fx.db, manual_input("用户对花生过敏"))
            .await
            .expect("创建应成功");

        fx.service
            .update(
                &fx.db,
                &created.id,
                UpdateMemoryInput {
                    content: Some("用户对花生过敏".to_string()),
                    category: None,
                    evidence: None,
                },
            )
            .await
            .expect("无变化更新应成功");

        let detail = fx.service.get(&fx.db, &created.id).expect("详情应成功");
        assert_eq!(detail.history.len(), 1, "无实际变化不应追加 UPDATE");
    }

    fn insert_test_provider(db: &Database, id: &str, name: &str) {
        let now = now_millis();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO model_configs \
                 (id, name, base_url, model, secret_ref, temperature, max_tokens, is_default, created_at, updated_at, context_window, extra_params, models, model_settings, api_format) \
                 VALUES (?1, ?2, 'https://api.example.com/v1', 'text-embedding-3-small', NULL, 0.7, NULL, 1, ?3, ?3, 65536, '[]', '[\"text-embedding-3-small\"]', '{}', 'chat')",
                rusqlite::params![id, name, now],
            )?;
            Ok(())
        })
        .expect("插入测试服务商失败");
    }

    #[tokio::test]
    async fn save_embedding_config_persists_remote_and_counts_mismatched_memories() {
        let fx = fixture();
        insert_test_provider(&fx.db, "provider-1", "OpenAI");
        fx.service
            .create(&fx.db, manual_input("用户喜欢拿铁"))
            .await
            .expect("创建记忆应成功");

        let status = fx
            .service
            .save_embedding_config(
                &fx.db,
                MemoryEmbeddingConfig {
                    source: MemoryEmbeddingSource::Remote,
                    model_config_id: Some("provider-1".to_string()),
                    model: Some("text-embedding-3-small".to_string()),
                },
            )
            .expect("切换远程模型应成功");

        assert_eq!(status.source, MemoryEmbeddingSource::Remote);
        assert_eq!(status.provider_config_id.as_deref(), Some("provider-1"));
        assert_eq!(status.provider_name.as_deref(), Some("OpenAI"));
        assert_eq!(status.model, "text-embedding-3-small");
        assert_eq!(status.state, MemoryEmbeddingState::Ready);
        assert_eq!(status.total_memory_count, 1);
        assert_eq!(status.mismatched_memory_count, 1);

        // 新建服务实例从 DB 恢复配置，应保留远程选择。
        let reloaded = MemoryService::with_embedder(
            fx.data_dir.clone(),
            Arc::new(FakeEmbedder::new(FAKE_DIM)),
        );
        reloaded.sync_embedding_config_from_db(&fx.db);
        let restored = reloaded.embedding_status(&fx.db);
        assert_eq!(restored.source, MemoryEmbeddingSource::Remote);
        assert_eq!(restored.model, "text-embedding-3-small");
    }

    #[tokio::test]
    async fn rebuild_embeddings_updates_mismatched_rows_without_touching_history() {
        let fx = fixture();
        let created = fx
            .service
            .create(&fx.db, manual_input("用户对海鲜过敏"))
            .await
            .expect("创建记忆应成功");

        // 模拟一条由其他模型生成的既有记忆。
        fx.db
            .with_conn(|conn| {
                store::update_memory_embedding_row(
                    conn,
                    &created.id,
                    &encode_embedding(&vec![0.1; 4]),
                    "remote:old-model",
                    4,
                )
            })
            .expect("模拟旧向量失败");

        let before = fx.service.embedding_status(&fx.db);
        assert_eq!(before.mismatched_memory_count, 1);

        let after = fx
            .service
            .rebuild_embeddings(&fx.db, false)
            .await
            .expect("重建向量应成功");
        assert_eq!(after.mismatched_memory_count, 0);
        assert_eq!(after.rebuild.state, MemoryEmbeddingRebuildState::Completed);
        assert_eq!(after.rebuild.processed, 1);
        assert_eq!(after.rebuild.total, 1);

        let detail = fx.service.get(&fx.db, &created.id).expect("详情应成功");
        assert_eq!(detail.history.len(), 1, "重建向量不应写入记忆变更历史");
    }

    #[tokio::test]
    async fn embedding_status_reports_deleted_provider_as_failed() {
        let fx = fixture();
        insert_test_provider(&fx.db, "provider-gone", "OldProvider");
        fx.service
            .save_embedding_config(
                &fx.db,
                MemoryEmbeddingConfig {
                    source: MemoryEmbeddingSource::Remote,
                    model_config_id: Some("provider-gone".to_string()),
                    model: Some("text-embedding-3-small".to_string()),
                },
            )
            .expect("保存远程配置应成功");

        fx.db
            .with_conn(|conn| {
                conn.execute("DELETE FROM model_configs WHERE id = 'provider-gone'", [])?;
                Ok(())
            })
            .expect("删除测试服务商失败");

        let status = fx.service.embedding_status(&fx.db);
        assert_eq!(status.source, MemoryEmbeddingSource::Remote);
        assert_eq!(status.state, MemoryEmbeddingState::Failed);
        assert!(status.error.as_deref().unwrap_or("").contains("已删除"));
    }
}
