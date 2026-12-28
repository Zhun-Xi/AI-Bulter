//! 流式对话命令：发送、重新生成、停止。
//!
//! 命令层只做校验、会话/节点准备与事件通道接线；真正的多轮工具循环在
//! `agent::agent_loop`。约束：绝不在 `.await` 期间持有数据库锁。

use std::sync::Arc;

use tauri::ipc::Channel;
use tauri::{AppHandle, State};

use crate::AppState;
use crate::agent::agent_loop::{
    AgentModel, AgentRun, AgentRunResult, SummaryModelTarget, run_agent,
};
use crate::agent::title_generator;
use crate::agent::approval_registry::ToolApprovalDecision;
use crate::error::{AppError, AppResult};
use crate::llm::provider::ChatProvider;
use crate::llm::reasoning::{ReasoningParams, resolve_reasoning_params};
use crate::llm::stream_event::ChatStreamEvent;
use crate::session::conversation_tree;
use crate::store::model_config_store;
use crate::store::models::{ConversationAttachment, ConversationNode, NodeStatus};
use crate::store::tool_approval_store;

use super::conversation::rename_default_conversation_title;
use super::with_conversation_repo;

#[derive(Debug)]
struct ActiveModel {
    id: String,
    base_url: String,
    api_format: String,
    model: String,
    api_key: String,
    temperature: f64,
    max_tokens: Option<i64>,
    context_window: i64,
    reasoning: Option<ReasoningParams>,
    extra_params: serde_json::Map<String, serde_json::Value>,
    custom_headers: Vec<crate::store::models::ModelConfigHeader>,
    /// 该模型声明支持的输入类型（用于附件校验，避免发送路径重复查库）。
    input_types: Vec<String>,
    /// 该模型是否声明支持图片输入；决定文档内嵌图片内联还是降级。
    allows_image: bool,
}

fn resolve_active_model(
    state: &AppState,
    model_config_id: Option<&str>,
    model: Option<&str>,
    reasoning_effort: Option<&str>,
) -> AppResult<ActiveModel> {
    let config = match model_config_id {
        Some(config_id) => state
            .db
            .with_conn(|conn| model_config_store::find_model_config_row(conn, config_id))?
            .ok_or_else(|| AppError::NotFound(format!("模型配置 {config_id} 不存在")))?,
        None => state
            .db
            .with_conn(|conn| model_config_store::find_default_model_config_row(conn))?
            .ok_or(AppError::NotConfigured)?,
    };
    // 先校验请求参数，再去读钥匙串；非法模型/强度不应触达外部密钥存储。
    let model = match model.map(str::trim).filter(|value| !value.is_empty()) {
        Some(model) => {
            if !config.models.iter().any(|candidate| candidate == model) {
                return Err(AppError::InvalidInput(format!(
                    "模型 {model} 不在配置「{}」的模型列表中",
                    config.name
                )));
            }
            model.to_string()
        }
        None => config.model.clone(),
    };
    // 空模型列表是合法的配置状态（新建厂商可先不挂模型），但发送必须有具体模型。
    if model.is_empty() {
        return Err(AppError::InvalidInput(format!(
            "配置「{}」还没有可用模型，请到设置 → 模型配置中添加",
            config.name
        )));
    }
    let setting = config.model_settings.get(&model);
    // 模型级窗口/输出上限优先，未设置时回落到厂商层默认值。
    let context_window = setting
        .and_then(|setting| setting.context_window)
        .unwrap_or(config.context_window);
    // 模型层两个输出上限字段同义，任一有值即覆盖厂商层。
    let max_tokens = setting
        .and_then(|setting| setting.max_output_tokens.or(setting.max_tokens))
        .or(config.max_tokens);
    // 采样温度同样支持模型级覆盖；未设置时沿用厂商层。
    let temperature = setting
        .and_then(|setting| setting.temperature)
        .unwrap_or(config.temperature);
    // 方言与默认强度只认模型级设置；模型未配置时按「不发送推理参数」处理。
    let reasoning = resolve_reasoning_params(setting, reasoning_effort, &model)?;
    let base_url = config.base_url.trim().to_string();
    if base_url.is_empty() {
        // 自定义厂商允许 Base URL 留空保存，发送前必须补齐。
        return Err(AppError::InvalidInput(format!(
            "配置「{}」还没有填写 Base URL，请到设置 → 模型配置中补齐",
            config.name
        )));
    }
    let api_key = state
        .secrets
        .get_api_key(&config.id)?
        .ok_or(AppError::NotConfigured)?;
    // 输入能力在解析阶段一次定下，避免装配/批量附件校验两处各自查库。
    let input_types = setting
        .map(|setting| setting.input_types.clone())
        .unwrap_or_default();
    let allows_image = input_types.iter().any(|item| item == "image");
    let extra_params = crate::llm::extra_params::build_body_params(&config.extra_params);
    Ok(ActiveModel {
        id: config.id,
        base_url,
        api_format: config.api_format,
        model,
        api_key,
        temperature,
        max_tokens,
        context_window,
        reasoning,
        extra_params,
        custom_headers: config.custom_headers,
        input_types,
        allows_image,
    })
}

/// 按模型声明的输入类型校验本轮附件。
///
/// 规则：文档附件要求 `text` 或 `pdf`（`.pdf` 需要 `pdf`）；图片要求 `image`；
/// 视频要求 `video`。模型没有声明任何输入类型时按「只支持文本」处理。
///
/// **文档内嵌图片不参与拒绝**：文档本身按 `text` 放行，图片在装配阶段按模型能力
/// 降级为文本说明（对齐 ZCode 的 `projectMessagesForInputFormat`）。理由是用户选的是
/// 「一份文档」，不该因为文档里恰好带图就整份发不出去。
fn validate_attachments_against_model(
    model: &ActiveModel,
    attachments: &[ConversationAttachment],
) -> AppResult<()> {
    if attachments.is_empty() {
        return Ok(());
    }
    let has = |value: &str| model.input_types.iter().any(|item| item == value);
    for attachment in attachments {
        let (required, label) = if attachment.kind == "image" {
            ("image", "图片")
        } else if attachment.kind == "video" {
            ("video", "视频")
        } else if attachment
            .name
            .to_ascii_lowercase()
            .ends_with(".pdf")
        {
            ("pdf", "PDF")
        } else {
            ("text", "文档")
        };
        let allowed = if required == "text" {
            // 文本能力：显式声明 text，或用 pdf 覆盖 PDF 文档。
            has("text") || (label == "PDF" && has("pdf"))
        } else {
            has(required)
        };
        if !allowed {
            return Err(AppError::InvalidInput(format!(
                "模型 {} 未声明支持{label}输入，请在「设置 → 模型」中为该模型勾选输入类型",
                model.model
            )));
        }
    }
    Ok(())
}

impl ActiveModel {
    fn into_agent_model(self) -> AgentModel {
        AgentModel {
            model: self.model,
            temperature: self.temperature,
            max_tokens: self.max_tokens,
            context_window: self.context_window,
            model_config_id: self.id,
            reasoning: self.reasoning,
            extra_params: self.extra_params,
            allows_image: self.allows_image,
        }
    }
}

struct AgentRunParams {
    conversation_id: String,
    request_id: String,
    node: ConversationNode,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtraUserMessage {
    pub content: String,
    pub attachments: Option<Vec<ConversationAttachment>>,
}

/// 单次合并发送的最大用户消息条数（含首条），防止异常队列撑爆上下文与树深度。
const MAX_BATCH_USER_MESSAGES: usize = 20;

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn send_message(
    state: State<'_, AppState>,
    app: AppHandle,
    conversation_id: Option<String>,
    content: String,
    request_id: String,
    is_temp: Option<bool>,
    on_event: Channel<ChatStreamEvent>,
    model_config_id: Option<String>,
    // 本次请求使用的具体模型；缺省为配置的主模型。
    model: Option<String>,
    // 本次请求的思考强度临时覆盖；缺省走模型/厂商默认。
    reasoning_effort: Option<String>,
    attachments: Option<Vec<ConversationAttachment>>,
    extra_user_messages: Option<Vec<ExtraUserMessage>>,
) -> AppResult<()> {
    let mut content = content.trim().to_string();
    let attachments = normalize_attachments(attachments)?;
    if content.is_empty() && attachments.is_empty() {
        return Err(AppError::InvalidInput("消息内容不能为空".into()));
    }
    if content.is_empty() {
        // 仅附件也必须有可展示的正文，保证标题、预览与消息气泡一致。
        content = "请阅读以下附件内容。".to_string();
    }
    let app_state = state.inner();
    let mut extra_items: Vec<(String, Vec<ConversationAttachment>)> = Vec::new();
    let mut total_media_bytes = sum_attachment_media_bytes(&attachments);
    if let Some(extras) = extra_user_messages {
        for extra in extras {
            let extra_text = extra.content.trim().to_string();
            let extra_attachments = normalize_attachments(extra.attachments)?;
            if extra_text.is_empty() && extra_attachments.is_empty() {
                continue;
            }
            if 1 + extra_items.len() >= MAX_BATCH_USER_MESSAGES {
                return Err(AppError::InvalidInput(format!(
                    "单次合并发送最多 {MAX_BATCH_USER_MESSAGES} 条消息"
                )));
            }
            total_media_bytes =
                total_media_bytes.saturating_add(sum_attachment_media_bytes(&extra_attachments));
            if total_media_bytes > MAX_ATTACHMENT_MEDIA_BYTES {
                return Err(AppError::InvalidInput(format!(
                    "本批合并发送的附件图片合计超过 {} MB 上限，请减少附件或分批发送",
                    MAX_ATTACHMENT_MEDIA_BYTES / 1024 / 1024
                )));
            }
            let extra_text = if extra_text.is_empty() {
                "请阅读以下附件内容。".to_string()
            } else {
                extra_text
            };
            extra_items.push((extra_text, extra_attachments));
        }
    }
    let is_temp = is_temp.unwrap_or(false);
    let existing_id = conversation_id.clone();

    // 用户可见校验顺序：会话存在 → 模型可用；之后才注册与落库。
    let existing_needs_title = if let Some(existing_id) = existing_id.as_deref() {
        with_conversation_repo(app_state, existing_id, |repo| {
            let summary = repo.load_summary(existing_id)?;
            Ok(summary.title == crate::session::DEFAULT_CONVERSATION_TITLE)
        })?
    } else {
        false
    };
    let model = resolve_active_model(
        app_state,
        model_config_id.as_deref(),
        model.as_deref(),
        reasoning_effort.as_deref(),
    )?;
    let target_id = conversation_id.clone().unwrap_or_else(|| {
        if is_temp {
            crate::session::new_temp_conversation_id()
        } else {
            uuid::Uuid::new_v4().to_string()
        }
    });
    // 附件能力校验：直接复用 resolve_active_model 阶段已查出的 input_types，零额外查库。
    validate_attachments_against_model(&model, &attachments)?;
    for (_, item_attachments) in &extra_items {
        validate_attachments_against_model(&model, item_attachments)?;
    }
    let provider: Arc<dyn ChatProvider> = Arc::from(crate::llm::create_provider_with_session(
        &model.api_format,
        model.base_url.clone(),
        model.api_key.clone(),
        model.custom_headers.clone(),
        Some(&target_id),
    )?);
    let summary_target = resolve_summary_model_target(app_state, &model, &provider, &target_id);
    // 按会话互斥：同一会话的校验、注册与首个节点写入串行化。
    let cancel = app_state.generation.register(&request_id, &target_id)?;

    let title_seed = if existing_needs_title {
        crate::session::derive_title_from_content(&content)
    } else {
        String::new()
    };
    let prepared: AppResult<(String, String, ConversationNode, Vec<String>)> =
        if extra_items.is_empty() {
            prepare_send_exchange(
                app_state,
                existing_id.as_deref(),
                &target_id,
                is_temp,
                &content,
                &attachments,
            )
            .map(|(cid, user, assistant)| {
                let first_id = user.id.clone();
                (cid, first_id, assistant, vec![user.id])
            })
        } else {
            match existing_id.as_deref() {
                Some(existing) => {
                    let mut batch_items = Vec::with_capacity(1 + extra_items.len());
                    batch_items.push((content, attachments));
                    batch_items.extend(extra_items);
                    with_conversation_repo(app_state, existing, |repo| {
                        let (ids, assistant) = conversation_tree::append_exchange_batch_nodes(
                            repo,
                            existing,
                            batch_items,
                        )?;
                        let first_id = ids
                            .first()
                            .cloned()
                            .ok_or_else(|| AppError::Internal("批量用户节点为空".into()))?;
                        Ok((existing.to_string(), first_id, assistant, ids))
                    })
                }
                None => Err(AppError::InvalidInput(
                    "批量合并发送必须指定已有会话".into(),
                )),
            }
        };
    let (conversation_id, user_node_id, assistant_node, user_node_ids) = match prepared {
        Ok(value) => value,
        Err(err) => {
            app_state.generation.remove(&request_id);
            return Err(err);
        }
    };
    if existing_needs_title
        && !title_seed.is_empty()
        && let Err(err) = rename_default_conversation_title(app_state, &conversation_id, &title_seed)
    {
        tracing::warn!(conversation_id = %conversation_id, error = %err, "更新会话标题失败");
    }
    // 追加消息改变了活跃路径，旧摘要不再适用。
    app_state
        .compaction_cache
        .invalidate_conversation(&conversation_id);

    let _ = on_event.send(ChatStreamEvent::Started {
        request_id: request_id.clone(),
        conversation_id: conversation_id.clone(),
        user_node_id,
        assistant_node_id: assistant_node.id.clone(),
        user_node_ids,
    });

    let assistant_node_id = assistant_node.id.clone();
    let title_target = summary_target.clone();
    let result = run_agent_cli(
        app_state,
        provider.as_ref(),
        AgentRunParams {
            conversation_id: conversation_id.clone(),
            request_id: request_id.clone(),
            node: assistant_node,
        },
        model.into_agent_model(),
        Some(summary_target),
        cancel,
        &on_event,
    )
    .await;
    // 终态事件发送前已释放占用；这里兜底落库失败等提前返回的路径。
    app_state.generation.remove(&request_id);
    // 本轮回答正常结束后后台静默生成话题标题；用户已手动改名则任务内直接跳过。
    if matches!(&result, Ok(completed) if completed.status == NodeStatus::Complete) {
        title_generator::spawn_auto_title(app, title_target, conversation_id, assistant_node_id);
    }
    result.map(|_| ())
}

/// 单条消息最多携带的附件数量、提取文本总字符上限与媒体总字节上限。
const MAX_ATTACHMENTS: usize = 10;
const MAX_ATTACHMENT_TOTAL_CHARS: usize = 400_000;
/// 单条消息携带的全部媒体（独立图片/视频 + 文档内嵌图片）编码前的字节上限。
///
/// 取 32MB：比 ZCode 的 40MiB 保守，给正文和工具结果留出余量；
/// 超出后 base64 体积会翻到 43MB 以上，很多网关会直接拒收。
const MAX_ATTACHMENT_MEDIA_BYTES: u64 = 32 * 1024 * 1024;

fn sum_attachment_media_bytes(attachments: &[ConversationAttachment]) -> u64 {
    attachments
        .iter()
        .flat_map(|attachment| attachment.images.iter())
        .map(|image| image.size_bytes)
        .fold(0_u64, u64::saturating_add)
}

fn normalize_attachments(
    attachments: Option<Vec<ConversationAttachment>>,
) -> AppResult<Vec<ConversationAttachment>> {
    let normalized: Vec<ConversationAttachment> = attachments
        .unwrap_or_default()
        .into_iter()
        .filter_map(|mut attachment| {
            attachment.name = attachment.name.trim().to_string();
            attachment.text = attachment.text.trim().to_string();
            // 纯图文档（扫描件）文本为空但有内嵌图片，不能因此被丢弃。
            if attachment.name.is_empty()
                && attachment.text.is_empty()
                && attachment.images.is_empty()
            {
                return None;
            }
            if attachment.name.is_empty() {
                attachment.name = "未命名附件".into();
            }
            Some(attachment)
        })
        .collect();
    if normalized.len() > MAX_ATTACHMENTS {
        return Err(AppError::InvalidInput(format!(
            "单条消息最多携带 {MAX_ATTACHMENTS} 个附件"
        )));
    }
    let total_chars: usize = normalized
        .iter()
        .map(|attachment| attachment.text.chars().count())
        .sum();
    if total_chars > MAX_ATTACHMENT_TOTAL_CHARS {
        return Err(AppError::InvalidInput(format!(
            "附件文本总长度不能超过 {MAX_ATTACHMENT_TOTAL_CHARS} 字"
        )));
    }
    // 图片没有字符数概念，只能按字节兜住：10 张 20MB 的内嵌图会拼出 200MB 请求体。
    // 独立图片/视频附件的体积由单文件 20MB 上限约束，这里只统计内嵌图片。
    let total_media_bytes = sum_attachment_media_bytes(&normalized);
    if total_media_bytes > MAX_ATTACHMENT_MEDIA_BYTES {
        return Err(AppError::InvalidInput(format!(
            "附件图片合计超过 {} MB 上限，请减少附件或压缩图片后重试",
            MAX_ATTACHMENT_MEDIA_BYTES / 1024 / 1024
        )));
    }
    Ok(normalized)
}

/// 会话不存在时由后端创建：持久化会话与临时会话都只在此处落库。
fn prepare_send_exchange(
    state: &AppState,
    existing_id: Option<&str>,
    target_id: &str,
    is_temp: bool,
    content: &str,
    attachments: &[ConversationAttachment],
) -> AppResult<(String, ConversationNode, ConversationNode)> {
    if let Some(conversation_id) = existing_id {
        return with_conversation_repo(state, conversation_id, |repo| {
            let (user, assistant, _context) =
                conversation_tree::append_exchange(repo, conversation_id, content, attachments)?;
            Ok((conversation_id.to_string(), user, assistant))
        });
    }

    let (user, assistant) = conversation_tree::prepare_exchange(target_id, content, attachments);
    let nodes = vec![user.clone(), assistant.clone()];
    let derived_title = crate::session::derive_title_from_content(content);
    let title = if derived_title.is_empty() {
        crate::session::DEFAULT_CONVERSATION_TITLE.to_string()
    } else {
        derived_title
    };
    if is_temp {
        state.temp_sessions.create_session_with_nodes(
            target_id,
            &title,
            &nodes,
            Some(&assistant.id),
        )?;
        return Ok((target_id.to_string(), user, assistant));
    }
    state.db.with_conn(|conn| {
        crate::store::conversation_store::create_conversation_with_nodes_in_db(
            conn,
            target_id,
            &title,
            &nodes,
            Some(&assistant.id),
        )
    })?;
    Ok((target_id.to_string(), user, assistant))
}

#[tauri::command]
pub async fn regenerate_message(
    state: State<'_, AppState>,
    app: AppHandle,
    conversation_id: String,
    assistant_node_id: String,
    request_id: String,
    on_event: Channel<ChatStreamEvent>,
    model_config_id: Option<String>,
    model: Option<String>,
    reasoning_effort: Option<String>,
) -> AppResult<()> {
    let app_state = state.inner();
    let model = resolve_active_model(
        app_state,
        model_config_id.as_deref(),
        model.as_deref(),
        reasoning_effort.as_deref(),
    )?;
    let provider: Arc<dyn ChatProvider> = Arc::from(crate::llm::create_provider_with_session(
        &model.api_format,
        model.base_url.clone(),
        model.api_key.clone(),
        model.custom_headers.clone(),
        Some(&conversation_id),
    )?);
    let summary_target =
        resolve_summary_model_target(app_state, &model, &provider, &conversation_id);

    let cancel = app_state
        .generation
        .register(&request_id, &conversation_id)?;
    let prepared = with_conversation_repo(app_state, &conversation_id, |repo| {
        let node =
            conversation_tree::regenerate_sibling(repo, &conversation_id, &assistant_node_id)?;
        Ok(node)
    });
    let assistant_node = match prepared {
        Ok(node) => node,
        Err(err) => {
            app_state.generation.remove(&request_id);
            return Err(err);
        }
    };
    // 重新生成了新分支，旧摘要不再适用。
    app_state
        .compaction_cache
        .invalidate_conversation(&conversation_id);

    let _ = on_event.send(ChatStreamEvent::Started {
        request_id: request_id.clone(),
        conversation_id: conversation_id.clone(),
        user_node_id: assistant_node.parent_id.clone().unwrap_or_default(),
        assistant_node_id: assistant_node.id.clone(),
        user_node_ids: assistant_node.parent_id.clone().into_iter().collect(),
    });

    let assistant_node_id = assistant_node.id.clone();
    let title_target = summary_target.clone();
    let result = run_agent_cli(
        app_state,
        provider.as_ref(),
        AgentRunParams {
            conversation_id: conversation_id.clone(),
            request_id: request_id.clone(),
            node: assistant_node,
        },
        model.into_agent_model(),
        Some(summary_target),
        cancel,
        &on_event,
    )
    .await;
    // 终态事件发送前已释放占用；这里兜底落库失败等提前返回的路径。
    app_state.generation.remove(&request_id);
    if matches!(&result, Ok(completed) if completed.status == NodeStatus::Complete) {
        title_generator::spawn_auto_title(app, title_target, conversation_id, assistant_node_id);
    }
    result.map(|_| ())
}

/// 解析 thinking 摘要 `side_task` 使用的模型与 provider；未配置或配置不可用时自动沿用主模型。
fn resolve_summary_model_target(
    state: &AppState,
    active: &ActiveModel,
    active_provider: &Arc<dyn ChatProvider>,
    conversation_id: &str,
) -> SummaryModelTarget {
    let settings = crate::commands::app::load_chat_process_settings(&state.db);
    if let Some(config_id) = settings.summary_model_config_id.as_deref()
        && let Ok(summary_model) =
            resolve_active_model(state, Some(config_id), settings.summary_model.as_deref(), None)
        && let Ok(summary_provider) = crate::llm::create_provider_with_session(
            &summary_model.api_format,
            summary_model.base_url.clone(),
            summary_model.api_key.clone(),
            summary_model.custom_headers.clone(),
            Some(conversation_id),
        )
    {
        return SummaryModelTarget {
            provider: Arc::from(summary_provider),
            model: summary_model.model,
            extra_params: summary_model.extra_params,
        };
    }
    SummaryModelTarget {
        provider: Arc::clone(active_provider),
        model: settings.summary_model.unwrap_or_else(|| active.model.clone()),
        extra_params: active.extra_params.clone(),
    }
}

async fn run_agent_cli(
    state: &AppState,
    provider: &dyn ChatProvider,
    params: AgentRunParams,
    model: AgentModel,
    summary_model: Option<SummaryModelTarget>,
    cancel: tokio_util::sync::CancellationToken,
    on_event: &Channel<ChatStreamEvent>,
) -> AppResult<AgentRunResult> {
    run_agent(AgentRun {
        state,
        provider,
        conversation_id: params.conversation_id,
        request_id: params.request_id,
        node: params.node,
        model,
        summary_model,
        cancel,
        sink: on_event,
    })
    .await
}

#[tauri::command]
pub fn stop_generation(state: State<'_, AppState>, request_id: String) -> AppResult<()> {
    if !state.generation.request_stop(&request_id) {
        tracing::debug!(request_id = %request_id, "停止请求对应的生成任务不存在");
    }
    // 审批等待与工具执行都以取消令牌为准；这里同步解除待审批的 oneshot。
    state.approvals.cancel_request(&request_id);
    Ok(())
}

/// 「待发送」让位：只打标记，当前 step 的工具全部执行并在结果落库后结束本轮，由排队消息接管下一轮。
#[tauri::command]
pub fn steer_generation(state: State<'_, AppState>, request_id: String) -> AppResult<()> {
    if !state.generation.request_steer(&request_id) {
        tracing::debug!(request_id = %request_id, "让位请求对应的生成任务已结束或不存在");
    }
    Ok(())
}

/// 审批决策入口：`always_allow` 先落长期规则，写库成功后才唤醒等待者。
#[tauri::command]
pub fn resolve_tool_approval(
    state: State<'_, AppState>,
    request_id: String,
    tool_call_id: String,
    decision: ToolApprovalDecision,
) -> AppResult<()> {
    if decision == ToolApprovalDecision::AlwaysAllow {
        let model_name = state
            .approvals
            .find_model_name(&request_id, &tool_call_id)
            .ok_or_else(|| {
                AppError::NotFound(format!("审批请求 {request_id}/{tool_call_id} 不存在"))
            })?;
        // 能否落长期规则由工具的审批声明决定：`always_ask` 的工具（删除类）与
        // `allow_always = Never` 的工具一律不写，Agent 内部按本次允许执行。
        let approval_spec = state
            .approvals
            .find_approval_spec(&request_id, &tool_call_id)
            .unwrap_or(crate::tools::ToolApprovalSpec::ASK);
        if crate::tools::approval::can_persist_allow(approval_spec) {
            // 写库失败直接返回错误、不唤醒：用户可重试，规则与决策不会不一致。
            state.db.with_conn(|conn| {
                tool_approval_store::upsert_tool_approval_policy(conn, &model_name, "allow")
            })?;
        }
    }
    state
        .approvals
        .resolve(&request_id, &tool_call_id, decision)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::secret_store::SecretStore;
    use crate::session::generation_registry::GenerationRegistry;
    use crate::session::temp_session_store::TempSessionStore;
    use crate::store::db::Database;
    use crate::store::migration;

    fn test_state() -> AppState {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| -> AppResult<()> {
                migration::run_migrations(conn)?;
                Ok(())
            })
            .expect("迁移失败");
        let plugins = crate::plugin::PluginHost::new(&database).expect("插件宿主初始化失败");
        AppState {
            db: database,
            temp_sessions: TempSessionStore::new(),
            generation: GenerationRegistry::new(),
            secrets: SecretStore::new(&std::env::temp_dir()),
            approvals: crate::agent::approval_registry::ApprovalRegistry::new(),
            mcp: crate::mcp::McpManager::new(),
            scripts: crate::script::ScriptManager::new(std::env::temp_dir()),
            plugins,
            compaction_cache: crate::llm::compaction::CompactionCache::new(),
            memory: crate::memory::MemoryService::new(std::env::temp_dir()),
            data_dir: std::path::PathBuf::from("."),
        }
    }

    /// 插入一条无 Key 的默认配置；模型/强度校验发生在读钥匙串之前，测试无需真实密钥。
    fn insert_config(
        state: &AppState,
        models: &[&str],
        model_settings: std::collections::BTreeMap<String, crate::store::models::ModelSetting>,
    ) {
        let row = model_config_store::ModelConfigRow {
            id: "cfg1".into(),
            name: "测试厂商".into(),
            base_url: "https://api.example.com/v1".into(),
            model: models[0].to_string(),
            models: models.iter().map(|model| model.to_string()).collect(),
            secret_ref: None,
            temperature: 0.7,
            max_tokens: None,
            is_default: true,
            context_window: model_config_store::DEFAULT_CONTEXT_WINDOW,
            api_format: "chat".into(),
            model_settings,
            preset_id: None,
            custom_headers: vec![],
            extra_params: vec![],
            created_at: 1,
            updated_at: 1,
        };
        state
            .db
            .with_conn(|conn| model_config_store::insert_model_config(conn, &row, true))
            .expect("插入配置失败");
    }

    #[test]
    fn resolve_active_model_without_default_reports_not_configured() {
        let state = test_state();
        assert!(matches!(
            resolve_active_model(&state, None, None, None),
            Err(AppError::NotConfigured)
        ));
    }

    #[test]
    fn resolve_active_model_with_unknown_id_reports_not_found() {
        let state = test_state();
        assert!(matches!(
            resolve_active_model(&state, Some("missing-config"), None, None),
            Err(AppError::NotFound(_))
        ));
    }

    #[test]
    fn resolve_active_model_rejects_model_outside_config() {
        let state = test_state();
        insert_config(&state, &["model-a", "model-b"], Default::default());
        let error = resolve_active_model(&state, Some("cfg1"), Some("model-c"), None)
            .expect_err("不在列表中的模型应被拒绝");
        assert!(matches!(error, AppError::InvalidInput(_)));
    }

    #[test]
    fn resolve_active_model_rejects_invalid_or_unsupported_effort() {
        let state = test_state();
        let mut model_settings = std::collections::BTreeMap::new();
        model_settings.insert(
            "model-b".to_string(),
            crate::store::models::ModelSetting {
                supports_reasoning: false,
                ..Default::default()
            },
        );
        insert_config(&state, &["model-a", "model-b"], model_settings);

        let invalid = resolve_active_model(&state, Some("cfg1"), Some("model-a"), Some("bogus"))
            .expect_err("非法强度应被拒绝");
        assert!(matches!(invalid, AppError::InvalidInput(_)));

        let unsupported = resolve_active_model(
            &state,
            Some("cfg1"),
            Some("model-b"),
            Some("high"),
        )
        .expect_err("不支持思考的模型应拒绝强度覆盖");
        assert!(matches!(unsupported, AppError::InvalidInput(_)));
    }

    #[test]
    fn validate_attachments_uses_active_model_input_types_without_db() {
        let model = ActiveModel {
            id: "missing-in-db".into(),
            base_url: "https://api.example.com/v1".into(),
            api_format: "chat".into(),
            model: "model-a".into(),
            api_key: "sk-test".into(),
            temperature: 0.7,
            max_tokens: None,
            context_window: 128_000,
            reasoning: None,
            extra_params: serde_json::Map::new(),
            custom_headers: vec![],
            input_types: vec!["text".into(), "image".into()],
            allows_image: true,
        };
        let image = ConversationAttachment {
            name: "photo.png".into(),
            kind: "image".into(),
            ..Default::default()
        };
        let pdf = ConversationAttachment {
            name: "spec.pdf".into(),
            kind: "text".into(),
            ..Default::default()
        };
        assert!(validate_attachments_against_model(&model, &[image]).is_ok());
        assert!(matches!(
            validate_attachments_against_model(&model, &[pdf]),
            Err(AppError::InvalidInput(_))
        ));
    }
}
