//! 内置记忆 MCP 工具：进程内执行，复用 `MemoryService` 的写入与检索逻辑。
//!
//! 工具目录与参数 Schema 由本模块提供，供工具注册表与 MCP 管理器读取；
//! 实际执行入口是 Agent 工具执行器，不建立真实 MCP 连接。

use serde_json::{Map, Value, json};

use crate::mcp::config::McpToolInfo;
use crate::memory::models::{
    MemoryCategory, MemorySource, MemoryStatus, MemoryTurnContext,
};
use crate::memory::service::{
    CreateMemoryInput, MemoryListQuery, MemoryService, UpdateMemoryInput,
};
use crate::memory::evidence::{EvidenceFileInput, EvidenceInput};
use crate::store::db::Database;
use crate::tools::definitions::{ToolDefinition, ToolSource};
use crate::tools::naming;

pub const PROVIDER: &str = "memory";

pub const TOOL_SEARCH_MEMORY: &str = "search_memory";
pub const TOOL_LIST_MEMORIES: &str = "list_memories";
pub const TOOL_SEARCH_EVIDENCE: &str = "search_evidence";
pub const TOOL_ADD_MEMORY: &str = "add_memory";
pub const TOOL_UPDATE_MEMORY: &str = "update_memory";
pub const TOOL_DELETE_MEMORY: &str = "delete_memory";

const DEFAULT_SEARCH_LIMIT: usize = 5;
const MAX_SEARCH_LIMIT: usize = 20;
const DEFAULT_LIST_LIMIT: usize = 20;
const MAX_LIST_LIMIT: usize = 50;
const EVIDENCE_SEARCH_LIMIT: usize = 20;
const SCORE_DECIMALS: f64 = 10_000.0;
/// 写入前疑似重复检索取回的条数上限。
const SUSPECTED_DUPLICATE_LIMIT: usize = 5;
/// 疑似重复的最低相似度：低于此分不提示，避免把无关记忆当成重复。
const SUSPECTED_DUPLICATE_MIN_SCORE: f64 = 0.80;

/// 六个记忆工具的目录信息：顺序稳定，供注册表与设置页展示。
pub fn tool_infos() -> Vec<McpToolInfo> {
    vec![
        McpToolInfo {
            name: TOOL_SEARCH_MEMORY.to_string(),
            description: "检索长期记忆。回答依赖用户个人情况、偏好或历史约定时先调用；\
自动召回不足时可调整 query、提高 limit 或传 includeArchived=true 继续检索。"
                .to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "检索关键词，可为自然语言描述"
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 20,
                        "default": 5,
                        "description": "返回条数，默认 5"
                    },
                    "category": {
                        "type": "string",
                        "enum": ["profile", "preference", "plan", "procedure", "fact", "other"],
                        "description": "限定记忆分类"
                    },
                    "includeArchived": {
                        "type": "boolean",
                        "default": false,
                        "description": "是否同时检索已归档记忆"
                    }
                },
                "required": ["query"],
                "additionalProperties": false
            }),
        },
        McpToolInfo {
            name: TOOL_LIST_MEMORIES.to_string(),
            description: "按条件列出长期记忆，用于总览或按分类、来源、状态筛选；不计算相关度。"
                .to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 50,
                        "default": 20,
                        "description": "返回条数，默认 20"
                    },
                    "category": {
                        "type": "string",
                        "enum": ["profile", "preference", "plan", "procedure", "fact", "other"],
                        "description": "限定记忆分类"
                    },
                    "source": {
                        "type": "string",
                        "enum": ["dialog", "document", "manual", "agent"],
                        "description": "限定记忆来源"
                    },
                    "status": {
                        "type": "string",
                        "enum": ["active", "archived"],
                        "description": "限定记忆状态"
                    }
                },
                "additionalProperties": false
            }),
        },
        McpToolInfo {
            name: TOOL_SEARCH_EVIDENCE.to_string(),
            description: "检索原始依据的提示词摘要与文件名，包含归档证据；不解析附件正文。\
需要确认某条记忆从哪次提示词或哪些附件提取时调用。"
                .to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "检索关键词，匹配提示词摘要或文件名"
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 20,
                        "default": 5,
                        "description": "返回条数，默认 5"
                    }
                },
                "required": ["query"],
                "additionalProperties": false
            }),
        },
        McpToolInfo {
            name: TOOL_ADD_MEMORY.to_string(),
            description: "新增一条长期记忆。内容的质量标准（完整性、专名、日期换算、该不该记）\
见系统提示词中的「长期记忆使用规则」，此处只说明接口行为：\
写入前先调用 search_memory 查重；本工具执行时还会自动检索相似记忆，\
结果放在返回值的 suspectedDuplicates 里——若其中某条确实是同一件事，改用 update_memory 更新它。\
saveEvidence 与 evidenceFiles 仅在记忆页策略为「交给 AI 判断」时生效。"
                .to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "content": {
                        "type": "string",
                        "description": "记忆内容：自包含、上下文完整的事实陈述（含对象、时间、变化前后）"
                    },
                    "category": {
                        "type": "string",
                        "enum": ["profile", "preference", "plan", "procedure", "fact", "other"],
                        "description": "记忆分类，缺省为 other"
                    },
                    "saveEvidence": {
                        "type": "boolean",
                        "default": false,
                        "description": "是否把当前提示词保存为原始依据；仅在保存策略为「交给 AI」时生效，用户设为全存/全不存时以此为准"
                    },
                    "evidenceFiles": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "实际使用的附件文件名，必须是本轮附件中的名称"
                    }
                },
                "required": ["content"],
                "additionalProperties": false
            }),
        },
        McpToolInfo {
            name: TOOL_UPDATE_MEMORY.to_string(),
            description: "更新一条已有记忆。内容的质量标准见系统提示词中的「长期记忆使用规则」，\
此处只说明接口行为：先用 search_memory 找到目标，再整体替换 content；\
未传 content 时只改分类。saveEvidence 与 evidenceFiles 仅在记忆页策略为「交给 AI 判断」时生效。"
                .to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "id": {
                        "type": "string",
                        "description": "要更新的记忆 id"
                    },
                    "content": {
                        "type": "string",
                        "description": "新的记忆内容：自包含、上下文完整"
                    },
                    "category": {
                        "type": "string",
                        "enum": ["profile", "preference", "plan", "procedure", "fact", "other"],
                        "description": "新的记忆分类"
                    },
                    "saveEvidence": {
                        "type": "boolean",
                        "default": false,
                        "description": "是否把当前提示词保存为原始依据；仅在保存策略为「交给 AI」时生效"
                    },
                    "evidenceFiles": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "实际使用的附件文件名，必须是本轮附件中的名称"
                    }
                },
                "required": ["id"],
                "additionalProperties": false
            }),
        },
        McpToolInfo {
            name: TOOL_DELETE_MEMORY.to_string(),
            description: "删除一条记忆。删除会触发审批；调用前先用自然语言告诉用户准备删除哪条记忆。"
                .to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "id": {
                        "type": "string",
                        "description": "要删除的记忆 id"
                    }
                },
                "required": ["id"],
                "additionalProperties": false
            }),
        },
    ]
}

/// 供工具注册表使用的进程内定义，模型可见名统一加 `builtin-memory__` 前缀。
pub fn tool_definitions() -> Vec<ToolDefinition> {
    tool_infos()
        .into_iter()
        .map(|info| ToolDefinition {
            server_id: crate::memory::BUILTIN_MEMORY_SERVER_ID.to_string(),
            model_name: naming::build_model_name(crate::memory::BUILTIN_MEMORY_SERVER_ID, &info.name),
            tool_name: info.name,
            description: info.description,
            parameters: info.parameters,
            source: ToolSource::Builtin,
        })
        .collect()
}

/// 执行记忆工具。参数与业务错误都转成可读字符串，不 panic。
pub async fn execute(
    service: &MemoryService,
    db: &Database,
    context: &MemoryTurnContext,
    tool_name: &str,
    arguments: &Value,
) -> Result<String, String> {
    let object = arguments
        .as_object()
        .ok_or_else(|| "参数必须是 JSON 对象".to_string())?;

    match tool_name {
        TOOL_SEARCH_MEMORY => execute_search_memory(service, db, object).await,
        TOOL_LIST_MEMORIES => execute_list_memories(service, db, object),
        TOOL_SEARCH_EVIDENCE => execute_search_evidence(service, db, object),
        TOOL_ADD_MEMORY => execute_add_memory(service, db, context, object).await,
        TOOL_UPDATE_MEMORY => execute_update_memory(service, db, context, object).await,
        TOOL_DELETE_MEMORY => execute_delete_memory(service, db, object).await,
        other => Err(format!("未知的记忆工具: {other}")),
    }
}

async fn execute_search_memory(
    service: &MemoryService,
    db: &Database,
    object: &Map<String, Value>,
) -> Result<String, String> {
    let query = required_string(object, "query")?;
    let limit = optional_limit(object, "limit", DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT)?;
    let category = optional_enum(object, "category", MemoryCategory::from_db)?;
    let include_archived = optional_bool(object, "includeArchived", false)?;

    // `includeArchived` 只控制是否把归档纳入候选；命中语义不再靠 status 重载。
    let outcome = service
        .search(db, &query, category, None, None, !include_archived, limit)
        .await
        .map_err(|err| err.to_string())?;

    let results: Vec<Value> = outcome
        .items
        .iter()
        .map(|hit| {
            json!({
                "id": hit.memory.id,
                "content": hit.memory.content,
                "category": hit.memory.category,
                "score": round_score(hit.score),
                "status": hit.memory.status,
                "updatedAt": hit.memory.updated_at,
            })
        })
        .collect();
    to_json(json!({ "results": results }))
}

fn execute_list_memories(
    service: &MemoryService,
    db: &Database,
    object: &Map<String, Value>,
) -> Result<String, String> {
    let limit = optional_limit(object, "limit", DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT)?;
    let category = optional_enum(object, "category", MemoryCategory::from_db)?;
    let source = optional_enum(object, "source", MemorySource::from_db)?;
    let status = optional_enum(object, "status", MemoryStatus::from_db)?;

    let listed = service
        .list(
            db,
            MemoryListQuery {
                query: None,
                category,
                source,
                status,
                time_range: None,
                limit,
                offset: 0,
            },
        )
        .map_err(|err| err.to_string())?;

    let results: Vec<Value> = listed
        .items
        .iter()
        .map(|record| {
            json!({
                "id": record.id,
                "content": record.content,
                "category": record.category,
                "source": record.source,
                "status": record.status,
                "updatedAt": record.updated_at,
                "evidenceCount": record.evidence.len(),
            })
        })
        .collect();
    to_json(json!({ "results": results }))
}

fn execute_search_evidence(
    service: &MemoryService,
    db: &Database,
    object: &Map<String, Value>,
) -> Result<String, String> {
    let query = required_string(object, "query")?;
    let limit = optional_limit(object, "limit", DEFAULT_SEARCH_LIMIT, 1, EVIDENCE_SEARCH_LIMIT)?;

    let hits = service
        .search_evidence(db, &query, limit)
        .map_err(|err| err.to_string())?;

    let results: Vec<Value> = hits
        .iter()
        .map(|hit| {
            json!({
                "evidenceId": hit.evidence_id,
                "promptExcerpt": hit.prompt_excerpt,
                "fileNames": hit.file_names,
                "status": hit.status,
                "updatedAt": hit.updated_at,
            })
        })
        .collect();
    to_json(json!({ "results": results }))
}

async fn execute_add_memory(
    service: &MemoryService,
    db: &Database,
    context: &MemoryTurnContext,
    object: &Map<String, Value>,
) -> Result<String, String> {
    let content = required_string(object, "content")?;
    let category = optional_enum(object, "category", MemoryCategory::from_db)?;
    let save_evidence = optional_bool(object, "saveEvidence", false)?;
    let evidence_files = optional_string_array(object, "evidenceFiles")?;

    // 写入前自动做一次相似检索，把「疑似重复」一并返回给模型。
    // 本产品没有 Mem0 那种把旧记忆强制喂进抽取提示词的机制，
    // 模型可能跳过 search_memory 直接写入，因此在这里做代码级兜底。
    // 检索失败不影响写入：向量模型不可用时只是没有重复提示。
    let suspected = find_suspected_duplicates(service, db, &content).await;

    let effective_save = effective_save_evidence(service, db, save_evidence);
    let (evidence, mut warnings) =
        build_evidence_input(context, effective_save, &evidence_files);

    let (outcome, service_warnings) = service
        .create_with_warnings(
            db,
            CreateMemoryInput {
                content,
                category,
                source: MemorySource::Dialog,
                source_conversation_id: Some(context.conversation_id.clone()),
                source_node_id: context.user_node_id.clone(),
                source_excerpt: Some(context.user_content.clone()),
                evidence,
            },
        )
        .await
        .map_err(|err| err.to_string())?;
    warnings.extend(service_warnings);

    // 命中同哈希既有记忆时不谎报 ADD：返回 NONE + 原 id，
    // 并在分类不一致时提示模型改用 update_memory。
    let event = if outcome.created {
        "ADD"
    } else if outcome.restored {
        "RESTORE"
    } else {
        "NONE"
    };
    let mut result = json!({
        "id": outcome.record.id,
        "event": event,
        "evidenceSaved": !outcome.record.evidence.is_empty(),
        "evidenceWarnings": warnings,
        "suspectedDuplicates": suspected,
        // 供前端在对话里渲染「已新增记忆」卡片：内容与分类直接给出，避免再查一次。
        "content": outcome.record.content,
        "category": outcome.record.category,
        "categoryLabel": memory_category_label(outcome.record.category),
    });
    if let Some(existing_category) = outcome.existing_category {
        result["existingCategory"] = json!(existing_category);
        if !outcome.category_applied {
            result["categoryHint"] =
                json!("该内容已存在且分类不同；如需改分类请调用 update_memory");
        }
    }
    to_json(result)
}

/// 记忆分类的中文标签，供卡片展示。
fn memory_category_label(category: MemoryCategory) -> &'static str {
    match category {
        MemoryCategory::Profile => "个人资料",
        MemoryCategory::Preference => "偏好",
        MemoryCategory::Plan => "计划",
        MemoryCategory::Procedure => "流程",
        MemoryCategory::Fact => "事实",
        MemoryCategory::Other => "其他",
    }
}

/// 写入前的「疑似重复」检索：返回与待写入内容语义最接近的既有记忆。///
/// 这是对 Mem0「把旧记忆喂进抽取提示词」的等价替代——本产品由模型自行决定
/// 是否调用 `search_memory`，可能跳过查重直接写入，因此在工具执行侧补一次。
/// 检索失败（向量模型未就绪等）只让提示为空，绝不影响写入本身。
async fn find_suspected_duplicates(
    service: &MemoryService,
    db: &Database,
    content: &str,
) -> Vec<Value> {
    let outcome = match service
        .search(
            db,
            content,
            None,
            None,
            None,
            true, // 只看活跃记忆
            SUSPECTED_DUPLICATE_LIMIT,
        )
        .await
    {
        Ok(outcome) => outcome,
        Err(err) => {
            tracing::debug!(error = %err, "写入前疑似重复检索失败，跳过提示");
            return Vec::new();
        }
    };

    outcome
        .items
        .iter()
        .filter(|hit| hit.score >= SUSPECTED_DUPLICATE_MIN_SCORE)
        .map(|hit| {
            json!({
                "id": hit.memory.id,
                "content": hit.memory.content,
                "category": hit.memory.category,
                "score": round_score(hit.score),
            })
        })
        .collect()
}

async fn execute_update_memory(
    service: &MemoryService,
    db: &Database,
    context: &MemoryTurnContext,
    object: &Map<String, Value>,
) -> Result<String, String> {
    let id = required_string(object, "id")?;
    let content = optional_content(object)?;
    let category = optional_enum(object, "category", MemoryCategory::from_db)?;
    let save_evidence = optional_bool(object, "saveEvidence", false)?;
    let evidence_files = optional_string_array(object, "evidenceFiles")?;
    let effective_save = effective_save_evidence(service, db, save_evidence);
    let (evidence, mut warnings) =
        build_evidence_input(context, effective_save, &evidence_files);

    let (record, service_warnings) = service
        .update_with_warnings(
            db,
            &id,
            UpdateMemoryInput {
                content,
                category,
                evidence,
            },
        )
        .await
        .map_err(|err| err.to_string())?;
    warnings.extend(service_warnings);

    to_json(json!({
        "id": record.id,
        "event": "UPDATE",
        "evidenceSaved": !record.evidence.is_empty(),
        "evidenceWarnings": warnings,
    }))
}

async fn execute_delete_memory(
    service: &MemoryService,
    db: &Database,
    object: &Map<String, Value>,
) -> Result<String, String> {
    let id = required_string(object, "id")?;
    let result = service
        .delete(db, &id)
        .await
        .map_err(|err| err.to_string())?;

    to_json(json!({
        "id": id,
        "event": "DELETE",
        // 摘要让工具卡在历史回放时也能显示删了什么，而不是裸 id。
        "summary": format!("已删除：{}", result.content_summary),
        "evidenceCleanupPending": !result.evidence_cleanup_pending.is_empty(),
    }))
}

/// 按用户在记忆页设置的保存策略求最终是否落证据。
///
/// - `all`：一律保存，忽略模型参数；
/// - `none`：一律不保存，忽略模型参数；
/// - `ai`：以模型传入的 `saveEvidence` 为准。
///
/// 读取设置失败时退回 `ai`，保持与原行为一致且不阻塞写入。
fn effective_save_evidence(service: &MemoryService, db: &Database, model_value: bool) -> bool {
    match service.get_settings(db) {
        Ok(settings) => match settings.evidence_policy {
            crate::memory::models::MemoryEvidencePolicy::All => true,
            crate::memory::models::MemoryEvidencePolicy::None => false,
            crate::memory::models::MemoryEvidencePolicy::Ai => model_value,
        },
        Err(_) => model_value,
    }
}

/// 识别本轮实际引用的附件；找不到的名称与空提示词只记警告，不中断写入。
fn build_evidence_input(
    context: &MemoryTurnContext,
    save_evidence: bool,
    file_names: &[String],
) -> (Option<EvidenceInput>, Vec<String>) {
    if !save_evidence {
        return (None, Vec::new());
    }
    if context.user_content.trim().is_empty() {
        return (None, vec!["当前提示词为空，未保存原始依据".to_string()]);
    }

    let mut warnings = Vec::new();
    let mut files = Vec::with_capacity(file_names.len());
    for name in file_names {
        match context
            .attachments
            .iter()
            .find(|attachment| attachment.name == *name)
        {
            Some(attachment) => files.push(EvidenceFileInput {
                name: attachment.name.clone(),
                source_path: attachment.source_path.clone(),
                fallback_text: Some(attachment.text.clone()),
            }),
            None => warnings.push(format!("未找到附件 {name}，已忽略该原始依据")),
        }
    }

    (
        Some(EvidenceInput {
            user_prompt: context.user_content.clone(),
            files,
        }),
        warnings,
    )
}

fn required_string(object: &Map<String, Value>, key: &str) -> Result<String, String> {
    let value = object
        .get(key)
        .ok_or_else(|| format!("缺少必需参数 {key}"))?;
    let text = value
        .as_str()
        .ok_or_else(|| format!("参数 {key} 必须是字符串"))?
        .trim();
    if text.is_empty() {
        return Err(format!("参数 {key} 不能为空"));
    }
    Ok(text.to_string())
}

fn optional_content(object: &Map<String, Value>) -> Result<Option<String>, String> {
    match optional_string(object, "content")? {
        Some(text) if text.is_empty() => Err("参数 content 不能为空".to_string()),
        other => Ok(other),
    }
}

fn optional_string(
    object: &Map<String, Value>,
    key: &str,
) -> Result<Option<String>, String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_str()
            .map(|text| Some(text.trim().to_string()))
            .ok_or_else(|| format!("参数 {key} 必须是字符串")),
    }
}

fn optional_bool(
    object: &Map<String, Value>,
    key: &str,
    default: bool,
) -> Result<bool, String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(value) => value
            .as_bool()
            .ok_or_else(|| format!("参数 {key} 必须是布尔值")),
    }
}

fn optional_limit(
    object: &Map<String, Value>,
    key: &str,
    default: usize,
    min: usize,
    max: usize,
) -> Result<usize, String> {
    let Some(value) = object.get(key) else {
        return Ok(default);
    };
    if value.is_null() {
        return Ok(default);
    }
    let raw = value
        .as_i64()
        .ok_or_else(|| format!("参数 {key} 必须是整数"))?;
    if raw < min as i64 || raw > max as i64 {
        return Err(format!("参数 {key} 必须在 {min}-{max} 之间"));
    }
    Ok(raw as usize)
}

fn optional_string_array(
    object: &Map<String, Value>,
    key: &str,
) -> Result<Vec<String>, String> {
    let Some(value) = object.get(key) else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let items = value
        .as_array()
        .ok_or_else(|| format!("参数 {key} 必须是字符串数组"))?;
    let mut names = Vec::with_capacity(items.len());
    for item in items {
        let name = item
            .as_str()
            .ok_or_else(|| format!("参数 {key} 必须是字符串数组"))?
            .trim();
        if !name.is_empty() {
            names.push(name.to_string());
        }
    }
    Ok(names)
}

fn optional_enum<T>(
    object: &Map<String, Value>,
    key: &str,
    parse: fn(&str) -> Option<T>,
) -> Result<Option<T>, String> {
    match optional_string(object, key)? {
        None => Ok(None),
        Some(raw) => parse(&raw).map(Some).ok_or_else(|| format!("参数 {key} 取值非法: {raw}")),
    }
}

fn round_score(score: f64) -> f64 {
    (score * SCORE_DECIMALS).round() / SCORE_DECIMALS
}

fn to_json(value: Value) -> Result<String, String> {
    serde_json::to_string(&value).map_err(|err| format!("序列化工具结果失败: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::embedder::FakeEmbedder;
    use crate::memory::models::MemoryStatus;
    use crate::store::migration;
    use std::fs;
    use std::sync::Arc;

    const FAKE_DIM: usize = 8;

    struct Fixture {
        db: Database,
        service: MemoryService,
        temp: tempfile::TempDir,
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
            MemoryService::with_embedder(data_dir, Arc::new(FakeEmbedder::new(FAKE_DIM)));
        Fixture { db, service, temp }
    }

    fn context(user_content: &str) -> MemoryTurnContext {
        MemoryTurnContext {
            conversation_id: "conv-1".to_string(),
            user_node_id: Some("node-1".to_string()),
            user_content: user_content.to_string(),
            attachments: Vec::new(),
        }
    }

    fn parse_result(text: &str) -> Value {
        serde_json::from_str(text).expect("工具结果应为合法 JSON")
    }

    fn tool_name_set(infos: &[McpToolInfo]) -> Vec<String> {
        infos.iter().map(|info| info.name.clone()).collect()
    }

    #[tokio::test]
    async fn tool_infos_and_definitions_expose_six_tools() {
        let infos = tool_infos();
        assert_eq!(
            tool_name_set(&infos),
            vec![
                TOOL_SEARCH_MEMORY,
                TOOL_LIST_MEMORIES,
                TOOL_SEARCH_EVIDENCE,
                TOOL_ADD_MEMORY,
                TOOL_UPDATE_MEMORY,
                TOOL_DELETE_MEMORY,
            ]
        );

        let search = &infos[0].parameters;
        assert_eq!(search["required"], json!(["query"]));
        assert_eq!(search["additionalProperties"], false);
        assert_eq!(search["properties"]["limit"]["minimum"], 1);
        assert_eq!(search["properties"]["limit"]["maximum"], 20);
        assert_eq!(search["properties"]["limit"]["default"], 5);
        assert_eq!(search["properties"]["includeArchived"]["default"], false);

        let add = &infos[3].parameters;
        assert_eq!(add["required"], json!(["content"]));
        assert_eq!(add["properties"]["saveEvidence"]["default"], false);
        assert_eq!(add["properties"]["evidenceFiles"]["type"], "array");
        // 质量要求由系统提示词承载，工具描述只讲接口行为并指向它。
        assert!(infos[3].description.contains("长期记忆使用规则"));
        assert!(infos[3].description.contains("suspectedDuplicates"));
        assert!(infos[4].description.contains("长期记忆使用规则"));
        assert_eq!(infos[4].parameters["properties"]["saveEvidence"]["default"], false);

        let delete = &infos[5].parameters;
        assert_eq!(delete["required"], json!(["id"]));

        let definitions = tool_definitions();
        assert_eq!(definitions.len(), 6);
        assert!(definitions
            .iter()
            .all(|definition| definition.source == ToolSource::Builtin));
        assert!(definitions.iter().any(
            |definition| definition.model_name == "builtin-memory__search_memory"
        ));
        assert!(definitions
            .iter()
            .all(|definition| !definition.description.is_empty()));
    }

    #[tokio::test]
    async fn add_search_list_update_delete_round_trip() {
        let fx = fixture();
        let ctx = context("记住我对花生过敏");

        let added = execute(
            &fx.service,
            &fx.db,
            &ctx,
            TOOL_ADD_MEMORY,
            &json!({ "content": "用户对花生过敏", "category": "preference" }),
        )
        .await
        .expect("新增应成功");
        let added = parse_result(&added);
        assert_eq!(added["event"], "ADD");
        assert_eq!(
            added["evidenceSaved"], true,
            "默认策略「全存」下不传 saveEvidence 也应落原始依据"
        );
        let id = added["id"].as_str().expect("应返回 id").to_string();

        let searched = execute(
            &fx.service,
            &fx.db,
            &ctx,
            TOOL_SEARCH_MEMORY,
            &json!({ "query": "用户对花生过敏" }),
        )
        .await
        .expect("检索应成功");
        let searched = parse_result(&searched);
        let results = searched["results"].as_array().expect("应有 results");
        assert_eq!(results.len(), 1);
        assert_eq!(results[0]["id"], id);
        assert_eq!(results[0]["category"], "preference");
        assert!(results[0]["score"].as_f64().is_some());

        let listed = execute(
            &fx.service,
            &fx.db,
            &ctx,
            TOOL_LIST_MEMORIES,
            &json!({ "limit": 5 }),
        )
        .await
        .expect("列表应成功");
        let listed = parse_result(&listed);
        let items = listed["results"].as_array().expect("应有 results");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["source"], "dialog");
        assert_eq!(
            items[0]["evidenceCount"], 1,
            "默认策略「全存」下应有一条原始依据"
        );

        let updated = execute(
            &fx.service,
            &fx.db,
            &ctx,
            TOOL_UPDATE_MEMORY,
            &json!({ "id": id, "content": "用户对芒果过敏" }),
        )
        .await
        .expect("更新应成功");
        let updated = parse_result(&updated);
        assert_eq!(updated["event"], "UPDATE");
        assert_eq!(updated["id"], id);

        let deleted = execute(
            &fx.service,
            &fx.db,
            &ctx,
            TOOL_DELETE_MEMORY,
            &json!({ "id": id }),
        )
        .await
        .expect("删除应成功");
        let deleted = parse_result(&deleted);
        assert_eq!(deleted["event"], "DELETE");
        assert!(
            deleted["summary"]
                .as_str()
                .expect("删除结果应带摘要")
                .contains("用户对芒果"),
            "摘要应包含被删记忆内容，避免卡片显示裸 id"
        );
        assert_eq!(
            deleted["evidenceCleanupPending"], true,
            "最后一条关联记忆删除后证据应进入清理待办"
        );

        let listed = execute(&fx.service, &fx.db, &ctx, TOOL_LIST_MEMORIES, &json!({}))
            .await
            .expect("列表应成功");
        assert_eq!(
            parse_result(&listed)["results"].as_array().expect("应有 results").len(),
            0
        );
    }

    #[tokio::test]
    async fn evidence_files_copy_attachment_into_evidence_dir() {
        let fx = fixture();
        let source_path = fx.temp.path().join("需求.docx");
        fs::write(&source_path, "合同正文").expect("源文件写入失败");

        let mut ctx = context("分析这份合同并记住金额");
        ctx.attachments = vec![crate::store::models::ConversationAttachment {
            name: "需求.docx".to_string(),
            text: "合同正文".to_string(),
            source_path: Some(source_path.to_string_lossy().into_owned()),
            kind: "text".into(),
            mime_type: None,
            images: Vec::new(),
        }];

        let added = execute(
            &fx.service,
            &fx.db,
            &ctx,
            TOOL_ADD_MEMORY,
            &json!({
                "content": "合同金额为十万元",
                "category": "fact",
                "saveEvidence": true,
                "evidenceFiles": ["需求.docx"]
            }),
        )
        .await
        .expect("带附件新增应成功");
        let added = parse_result(&added);
        assert_eq!(added["evidenceSaved"], true);
        assert_eq!(added["evidenceWarnings"], json!([]));

        let id = added["id"].as_str().expect("应返回 id");
        let detail = fx.service.get(&fx.db, id).expect("详情应成功");
        assert_eq!(detail.memory.evidence.len(), 1);
        assert_eq!(
            detail.memory.evidence[0].files,
            vec!["需求.docx".to_string()]
        );
        let dir = fx
            .service
            .evidence_abs_dir(&detail.memory.evidence[0].evidence_id);
        assert!(dir.join("用户提示词.md").is_file());
        assert_eq!(
            fs::read_to_string(dir.join("原始依据").join("需求.docx")).expect("附件副本应存在"),
            "合同正文"
        );
    }

    #[tokio::test]
    async fn unknown_attachment_produces_warning() {
        let fx = fixture();
        let mut ctx = context("记住我的偏好");
        ctx.attachments = vec![crate::store::models::ConversationAttachment {
            name: "实际.docx".to_string(),
            text: "实际正文".to_string(),
            source_path: None,
            kind: "text".into(),
            mime_type: None,
            images: Vec::new(),
        }];

        let added = execute(
            &fx.service,
            &fx.db,
            &ctx,
            TOOL_ADD_MEMORY,
            &json!({
                "content": "用户偏好简洁回答",
                "saveEvidence": true,
                "evidenceFiles": ["幽灵.docx"]
            }),
        )
        .await
        .expect("未知附件不应中断写入");
        let added = parse_result(&added);
        let warnings = added["evidenceWarnings"].as_array().expect("应有警告");
        assert_eq!(warnings.len(), 1);
        assert!(warnings[0].as_str().unwrap().contains("幽灵.docx"));

        let no_prompt = context("   ");
        let skipped = execute(
            &fx.service,
            &fx.db,
            &no_prompt,
            TOOL_ADD_MEMORY,
            &json!({ "content": "用户偏好无糖饮料", "saveEvidence": true }),
        )
        .await
        .expect("空提示词仍应保存记忆");
        let skipped = parse_result(&skipped);
        assert_eq!(skipped["evidenceSaved"], false);
        assert_eq!(
            skipped["evidenceWarnings"].as_array().expect("应有警告").len(),
            1
        );
    }

    #[tokio::test]
    async fn search_include_archived_controls_results() {
        let fx = fixture();
        let ctx = context("");

        let added = execute(
            &fx.service,
            &fx.db,
            &ctx,
            TOOL_ADD_MEMORY,
            &json!({ "content": "用户对花生过敏", "saveEvidence": false }),
        )
        .await
        .expect("新增应成功");
        let added = parse_result(&added);
        let id = added["id"].as_str().expect("应返回 id").to_string();
        assert_eq!(added["evidenceSaved"], false);

        fx.service
            .set_status(&fx.db, &id, MemoryStatus::Archived)
            .await
            .expect("归档应成功");

        let default_hits = execute(
            &fx.service,
            &fx.db,
            &ctx,
            TOOL_SEARCH_MEMORY,
            &json!({ "query": "用户对花生过敏" }),
        )
        .await
        .expect("默认检索应成功");
        assert_eq!(
            parse_result(&default_hits)["results"]
                .as_array()
                .expect("应有 results")
                .len(),
            0
        );

        let archived_hits = execute(
            &fx.service,
            &fx.db,
            &ctx,
            TOOL_SEARCH_MEMORY,
            &json!({ "query": "用户对花生过敏", "includeArchived": true }),
        )
        .await
        .expect("归档检索应成功");
        let archived_hits = parse_result(&archived_hits);
        let results = archived_hits["results"].as_array().expect("应有 results");
        assert_eq!(results.len(), 1);
        assert_eq!(results[0]["status"], "archived");
    }

    #[tokio::test]
    async fn invalid_arguments_return_readable_errors() {
        let fx = fixture();
        let ctx = context("");

        let not_object = execute(&fx.service, &fx.db, &ctx, TOOL_SEARCH_MEMORY, &json!("文本"))
            .await
            .expect_err("非对象应失败");
        assert!(not_object.contains("JSON 对象"));

        let missing_query =
            execute(&fx.service, &fx.db, &ctx, TOOL_SEARCH_MEMORY, &json!({})).await;
        assert!(missing_query.unwrap_err().contains("query"));

        let bad_limit = execute(
            &fx.service,
            &fx.db,
            &ctx,
            TOOL_SEARCH_MEMORY,
            &json!({ "query": "x", "limit": 21 }),
        )
        .await;
        assert!(bad_limit.unwrap_err().contains("1-20"));

        let unknown = execute(&fx.service, &fx.db, &ctx, "missing_tool", &json!({})).await;
        assert!(unknown.unwrap_err().contains("未知"));

        let missing_id = execute(&fx.service, &fx.db, &ctx, TOOL_DELETE_MEMORY, &json!({})).await;
        assert!(missing_id.unwrap_err().contains("id"));

        let not_found = execute(
            &fx.service,
            &fx.db,
            &ctx,
            TOOL_DELETE_MEMORY,
            &json!({ "id": "missing" }),
        )
        .await;
        assert!(not_found.is_err());
    }

    /// `add_memory` 应把最相似的既有记忆放进 `suspectedDuplicates`。
    #[tokio::test]
    async fn add_memory_reports_suspected_duplicates() {
        let fx = fixture();
        let ctx = context("记住我对花生过敏");

        execute(
            &fx.service,
            &fx.db,
            &ctx,
            TOOL_ADD_MEMORY,
            &json!({ "content": "用户对花生过敏" }),
        )
        .await
        .expect("首次写入应成功");

        // 近义改写：与既有记忆高度相似，应作为疑似重复提示出来。
        let second = execute(
            &fx.service,
            &fx.db,
            &ctx,
            TOOL_ADD_MEMORY,
            &json!({ "content": "用户对花生过敏反应明显" }),
        )
        .await
        .expect("第二次写入应成功");
        let second = parse_result(&second);
        let suspects = second["suspectedDuplicates"]
            .as_array()
            .expect("应始终返回 suspectedDuplicates 数组");
        assert!(
            !suspects.is_empty(),
            "近义内容应至少命中一条疑似重复，实际：{suspects:?}"
        );
        assert!(
            suspects[0]["content"]
                .as_str()
                .unwrap_or_default()
                .contains("花生"),
            "疑似重复应指向花生那条：{suspects:?}"
        );
    }

    /// 语义无关的新内容不应被标记为疑似重复。
    #[tokio::test]
    async fn add_memory_skips_unrelated_as_duplicate() {
        let fx = fixture();
        let ctx = context("记住我的爱好");

        execute(
            &fx.service,
            &fx.db,
            &ctx,
            TOOL_ADD_MEMORY,
            &json!({ "content": "用户对花生过敏" }),
        )
        .await
        .expect("首次写入应成功");

        let unrelated = execute(
            &fx.service,
            &fx.db,
            &ctx,
            TOOL_ADD_MEMORY,
            &json!({ "content": "用户每周三晚上打羽毛球" }),
        )
        .await
        .expect("写入应成功");
        let unrelated = parse_result(&unrelated);
        let suspects = unrelated["suspectedDuplicates"]
            .as_array()
            .expect("应始终返回数组");
        assert!(
            suspects.is_empty(),
            "无关内容不应被判为疑似重复：{suspects:?}"
        );
    }
}
