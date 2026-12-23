//! 记忆库命令：列表、检索、详情、增改删、统计与设置、向量模型状态、原始依据。
//!
//! 命令层只做参数归一化与枚举校验，业务规则全部由 `MemoryService` 承担。

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::AppState;
use crate::error::{AppError, AppResult};
use crate::memory::models::{
    EvidenceCleanupItem, MemoryCategory, MemoryDetail, MemoryEmbeddingConfig,
    MemoryEmbeddingSource, MemoryEmbeddingStatus, MemoryEvidencePolicy, MemoryListResult,
    MemoryRecord, MemorySearchHit, MemorySettings, MemorySource, MemoryStats, MemoryStatus,
    TestMemoryEmbeddingResult,
};
use crate::memory::service::{
    CreateMemoryInput, DeleteMemoryResult, MemoryListQuery, UpdateMemoryInput,
};
use crate::memory::store;

/// 检索结果包装：`total` 为过门控后的真实命中数，`items` 已按 `limit` 截断。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySearchResult {
    pub items: Vec<MemorySearchHit>,
    pub total: usize,
}

#[tauri::command]
pub fn list_memories(
    state: State<'_, AppState>,
    query: Option<String>,
    category: Option<String>,
    source: Option<String>,
    status: Option<String>,
    time_range: Option<String>,
    limit: Option<u32>,
    offset: Option<u32>,
) -> AppResult<MemoryListResult> {
    let query = MemoryListQuery {
        query: normalize_optional(query),
        category: parse_category(category)?,
        source: parse_source(source)?,
        status: parse_status(status)?,
        time_range: parse_time_range(time_range)?,
        limit: limit.unwrap_or(50) as usize,
        offset: offset.unwrap_or(0) as usize,
    };
    state.memory.list(&state.db, query)
}

#[tauri::command]
pub async fn search_memories(
    state: State<'_, AppState>,
    query: String,
    category: Option<String>,
    source: Option<String>,
    status: Option<String>,
    limit: Option<u32>,
) -> AppResult<MemorySearchResult> {
    let status_value = parse_status(status)?;
    // `only_active` 与显式 status 必须一致：
    // - 未指定 status 或指定 Active → 只在活跃记忆里检索；
    // - 指定 Archived → 必须在归档集合里检索，否则「归档 + 关键词」会退化成
    //   「取全部再按 status 过滤」，关键词被旁路掉。
    let only_active = !matches!(status_value, Some(MemoryStatus::Archived));
    let outcome = state
        .memory
        .search(
            &state.db,
            &query,
            parse_category(category)?,
            parse_source(source)?,
            status_value,
            only_active,
            limit.unwrap_or(20) as usize,
        )
        .await?;
    Ok(MemorySearchResult {
        items: outcome.items,
        total: outcome.total,
    })
}

#[tauri::command]
pub fn get_memory(state: State<'_, AppState>, memory_id: String) -> AppResult<MemoryDetail> {
    state.memory.get(&state.db, &memory_id)
}

/// 手动新建结果：`created=false` 表示命中同哈希既有记忆（未新增行）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateMemoryResult {
    pub memory: MemoryRecord,
    pub created: bool,
    pub restored: bool,
    pub existing_category: Option<MemoryCategory>,
    pub category_applied: bool,
}

#[tauri::command]
pub async fn create_memory(
    state: State<'_, AppState>,
    content: String,
    category: Option<String>,
) -> AppResult<CreateMemoryResult> {
    let source_excerpt = Some(content.clone());
    let (outcome, _warnings) = state
        .memory
        .create_with_warnings(
            &state.db,
            CreateMemoryInput {
                content,
                category: parse_category(category)?,
                source: MemorySource::Manual,
                source_conversation_id: None,
                source_node_id: None,
                source_excerpt,
                evidence: None,
            },
        )
        .await?;
    Ok(CreateMemoryResult {
        memory: outcome.record,
        created: outcome.created,
        restored: outcome.restored,
        existing_category: outcome.existing_category,
        category_applied: outcome.category_applied,
    })
}

#[tauri::command]
pub async fn update_memory(
    state: State<'_, AppState>,
    memory_id: String,
    content: Option<String>,
    category: Option<String>,
) -> AppResult<MemoryRecord> {
    state
        .memory
        .update(
            &state.db,
            &memory_id,
            UpdateMemoryInput {
                content,
                category: parse_category(category)?,
                evidence: None,
            },
        )
        .await
}

#[tauri::command]
pub async fn set_memory_status(
    state: State<'_, AppState>,
    memory_id: String,
    status: String,
) -> AppResult<MemoryRecord> {
    let status = parse_status(Some(status))?
        .ok_or_else(|| AppError::InvalidInput("记忆状态不能为空".into()))?;
    state
        .memory
        .set_status(&state.db, &memory_id, status)
        .await
}

#[tauri::command]
pub async fn delete_memory(
    state: State<'_, AppState>,
    memory_id: String,
) -> AppResult<DeleteMemoryResult> {
    state.memory.delete(&state.db, &memory_id).await
}

#[tauri::command]
pub fn get_memory_stats(state: State<'_, AppState>) -> AppResult<MemoryStats> {
    state.memory.stats(&state.db)
}

/// 证据目录磁盘占用。独立命令而不是塞进 `MemoryStats`：统计走 SQL，
/// 这个要递归扫盘，混在一起会让每次写入后的 `refreshStats` 都变慢。
#[tauri::command]
pub fn get_memory_evidence_usage(
    state: State<'_, AppState>,
) -> crate::memory::evidence::EvidenceDirUsage {
    state.memory.evidence_usage()
}

#[tauri::command]
pub fn get_memory_settings(state: State<'_, AppState>) -> AppResult<MemorySettings> {
    state.memory.get_settings(&state.db)
}

#[tauri::command]
pub fn save_memory_settings(
    state: State<'_, AppState>,
    auto_recall_enabled: Option<bool>,
    evidence_policy: Option<String>,
) -> AppResult<MemorySettings> {
    let mut settings = state.memory.get_settings(&state.db)?;
    if let Some(auto_recall_enabled) = auto_recall_enabled {
        settings.auto_recall_enabled = auto_recall_enabled;
    }
    if let Some(raw) = normalize_optional(evidence_policy) {
        settings.evidence_policy = MemoryEvidencePolicy::from_db(&raw)
            .ok_or_else(|| AppError::InvalidInput(format!("无效的原始依据策略: {raw}")))?;
    }
    state.memory.save_settings(&state.db, settings)
}

#[tauri::command]
pub fn get_memory_embedding_status(state: State<'_, AppState>) -> MemoryEmbeddingStatus {
    state.memory.embedding_status(&state.db)
}

#[tauri::command]
pub async fn load_memory_embedding(state: State<'_, AppState>) -> AppResult<MemoryEmbeddingStatus> {
    Ok(state.memory.load_embedding(&state.db).await)
}

/// 从压缩包或目录导入向量模型（离线场景：从电脑拷贝到手机）。
///
/// `source_path` 可以是 zip 文件或包含模型文件的目录。
#[tauri::command]
pub async fn import_memory_embedding(
    state: State<'_, AppState>,
    source_path: String,
) -> AppResult<MemoryEmbeddingStatus> {
    let source = std::path::PathBuf::from(source_path.trim());
    if !source.exists() {
        return Err(AppError::NotFound(format!(
            "路径不存在：{}",
            source.display()
        )));
    }
    state.memory.import_embedding_model(&state.db, source).await
}

/// 保存记忆词嵌入模型配置（本地内置或在线服务商）。
#[tauri::command]
pub fn save_memory_embedding_config(
    state: State<'_, AppState>,
    source: String,
    model_config_id: Option<String>,
    model: Option<String>,
) -> AppResult<MemoryEmbeddingStatus> {
    let parsed_source = MemoryEmbeddingSource::from_str(&source)
        .ok_or_else(|| AppError::InvalidInput(format!("无效的记忆模型来源：{source}")))?;
    state.memory.save_embedding_config(
        &state.db,
        MemoryEmbeddingConfig {
            source: parsed_source,
            model_config_id: normalize_optional(model_config_id),
            model: normalize_optional(model),
        },
    )
}

/// 测试词嵌入模型连通性与向量维度。
#[tauri::command]
pub async fn test_memory_embedding(
    state: State<'_, AppState>,
    source: String,
    model_config_id: Option<String>,
    model: Option<String>,
) -> AppResult<TestMemoryEmbeddingResult> {
    let parsed_source = MemoryEmbeddingSource::from_str(&source)
        .ok_or_else(|| AppError::InvalidInput(format!("无效的记忆模型来源：{source}")))?;
    state
        .memory
        .test_embedding(
            &state.db,
            &state.secrets,
            parsed_source,
            normalize_optional(model_config_id),
            normalize_optional(model),
        )
        .await
}

/// 用当前生效的词嵌入模型重建历史记忆向量。
#[tauri::command]
pub async fn rebuild_memory_embeddings(
    state: State<'_, AppState>,
    force: Option<bool>,
) -> AppResult<MemoryEmbeddingStatus> {
    state
        .memory
        .rebuild_embeddings(&state.db, force.unwrap_or(false))
        .await
}

#[tauri::command]
pub fn open_evidence_folder(state: State<'_, AppState>, evidence_id: String) -> AppResult<()> {
    let evidence_id = evidence_id.trim().to_string();
    let exists = state
        .db
        .with_conn(|conn| store::find_evidence_row(conn, &evidence_id))?
        .is_some();
    if !exists {
        return Err(AppError::NotFound(format!("证据记录 {evidence_id} 不存在")));
    }
    let dir = state.memory.evidence_abs_dir(&evidence_id);
    if !dir.is_dir() {
        return Err(AppError::NotFound("证据文件夹不存在".into()));
    }
    tauri_plugin_opener::reveal_item_in_dir(&dir)
        .map_err(|error| AppError::Internal(format!("打开证据文件夹失败: {error}")))
}

#[tauri::command]
pub fn list_pending_evidence_cleanups(
    state: State<'_, AppState>,
) -> AppResult<Vec<EvidenceCleanupItem>> {
    state.memory.list_pending_cleanups(&state.db)
}

#[tauri::command]
pub async fn resolve_evidence_cleanup(
    state: State<'_, AppState>,
    cleanup_id: String,
    action: String,
) -> AppResult<()> {
    let action = action.trim();
    if action != "delete" && action != "archive" {
        return Err(AppError::InvalidInput(
            "清理动作只能是 delete 或 archive".into(),
        ));
    }
    state
        .memory
        .resolve_cleanup(&state.db, &cleanup_id, action)
        .await
}

/// 空串与纯空白按未传处理，保持与前端 `undefined` 等价。
fn normalize_optional(value: Option<String>) -> Option<String> {
    value
        .map(|raw| raw.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn parse_category(value: Option<String>) -> AppResult<Option<MemoryCategory>> {
    match normalize_optional(value) {
        Some(raw) => MemoryCategory::from_db(&raw)
            .map(Some)
            .ok_or_else(|| AppError::InvalidInput(format!("无效的记忆分类: {raw}"))),
        None => Ok(None),
    }
}

fn parse_source(value: Option<String>) -> AppResult<Option<MemorySource>> {
    match normalize_optional(value) {
        Some(raw) => MemorySource::from_db(&raw)
            .map(Some)
            .ok_or_else(|| AppError::InvalidInput(format!("无效的记忆来源: {raw}"))),
        None => Ok(None),
    }
}

fn parse_status(value: Option<String>) -> AppResult<Option<MemoryStatus>> {
    match normalize_optional(value) {
        Some(raw) => MemoryStatus::from_db(&raw)
            .map(Some)
            .ok_or_else(|| AppError::InvalidInput(format!("无效的记忆状态: {raw}"))),
        None => Ok(None),
    }
}

fn parse_time_range(value: Option<String>) -> AppResult<Option<String>> {
    match normalize_optional(value) {
        Some(raw) if matches!(raw.as_str(), "all" | "last7" | "last30" | "older") => Ok(Some(raw)),
        Some(raw) => Err(AppError::InvalidInput(format!("无效的时间范围: {raw}"))),
        None => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn invalid_input_code(error: &AppError) -> &'static str {
        error.code()
    }

    #[test]
    fn category_accepts_known_values_and_absent_input() {
        assert_eq!(parse_category(None).expect("缺省应通过"), None);
        assert_eq!(
            parse_category(Some("   ".into())).expect("空串应通过"),
            None
        );
        assert_eq!(
            parse_category(Some("preference".into())).expect("合法分类应通过"),
            Some(MemoryCategory::Preference)
        );
        assert_eq!(
            parse_category(Some(" other ".into())).expect("首尾空白应归一"),
            Some(MemoryCategory::Other)
        );
    }

    #[test]
    fn category_rejects_unknown_value() {
        let error = parse_category(Some("unknown".into())).expect_err("未知分类应报错");
        assert_eq!(invalid_input_code(&error), "invalidInput");
        assert!(error.to_string().contains("无效的记忆分类"));
    }

    #[test]
    fn source_accepts_known_values_and_absent_input() {
        assert_eq!(parse_source(None).expect("缺省应通过"), None);
        assert_eq!(parse_source(Some("".into())).expect("空串应通过"), None);
        assert_eq!(
            parse_source(Some("dialog".into())).expect("合法来源应通过"),
            Some(MemorySource::Dialog)
        );
        assert_eq!(
            parse_source(Some("manual".into())).expect("合法来源应通过"),
            Some(MemorySource::Manual)
        );
    }

    #[test]
    fn source_rejects_unknown_value() {
        let error = parse_source(Some("email".into())).expect_err("未知来源应报错");
        assert_eq!(invalid_input_code(&error), "invalidInput");
        assert!(error.to_string().contains("无效的记忆来源"));
    }

    #[test]
    fn status_accepts_known_values_and_absent_input() {
        assert_eq!(parse_status(None).expect("缺省应通过"), None);
        assert_eq!(parse_status(Some("  ".into())).expect("空串应通过"), None);
        assert_eq!(
            parse_status(Some("active".into())).expect("合法状态应通过"),
            Some(MemoryStatus::Active)
        );
        assert_eq!(
            parse_status(Some("archived".into())).expect("合法状态应通过"),
            Some(MemoryStatus::Archived)
        );
    }

    #[test]
    fn status_rejects_unknown_value() {
        let error = parse_status(Some("deleted".into())).expect_err("未知状态应报错");
        assert_eq!(invalid_input_code(&error), "invalidInput");
        assert!(error.to_string().contains("无效的记忆状态"));
    }

    #[test]
    fn time_range_accepts_known_values_and_absent_input() {
        assert_eq!(parse_time_range(None).expect("缺省应通过"), None);
        assert_eq!(
            parse_time_range(Some(" ".into())).expect("空串应通过"),
            None
        );
        for value in ["all", "last7", "last30", "older"] {
            assert_eq!(
                parse_time_range(Some(value.to_string())).expect("合法时间范围应通过"),
                Some(value.to_string())
            );
        }
    }

    #[test]
    fn time_range_rejects_unknown_value() {
        let error = parse_time_range(Some("last90".into())).expect_err("未知时间范围应报错");
        assert_eq!(invalid_input_code(&error), "invalidInput");
        assert!(error.to_string().contains("无效的时间范围"));
    }
}
