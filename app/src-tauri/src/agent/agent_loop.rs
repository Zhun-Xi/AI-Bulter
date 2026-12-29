//! Agent 主循环：一次用户请求内可多轮「模型 → 工具 → 结果 → 模型」。
//!
//! 结构移植自 Codex `session/turn.rs` 与 ZCode `turn-loop.ts` / `turn-model-step.ts` /
//! `turn-tools.ts`：构造请求 → 流式采样 → 有工具调用则审批并执行、回填结果 → 继续循环。
//! 不包含沙箱、Guardian 或多 Agent 协作。
//!
//! 约束：
//! - 会话树与节点是唯一权威，协议中间消息只写入 `generation_meta.protocol_messages`；
//! - 绝不在 `.await` 期间持有数据库连接；
//! - 先释放生成槽位，再发终态事件。

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde_json::json;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::AppState;
use crate::agent::approval_registry::ToolApprovalDecision;
use crate::agent::thinking_summary::{ThinkingSummarizer, ThinkingSummaryOptions};
use crate::agent::intent_prefix::IntentPrefixParser;
use crate::agent::summary_presentation::{classify_tool_behavior, fallback_tool_intent};
use crate::agent::tool_assembly::build_toolsets_and_prompt;
use crate::commands::with_conversation_repo;
use crate::error::{AppError, AppResult};
use crate::llm::compaction::{self, CompactionEvent};
use crate::llm::provider::{
    ChatEventStream, ChatMessage, ChatProvider, ChatRequest, ProviderEvent, ProviderToolCall,
};
use crate::llm::reasoning::ReasoningParams;
use crate::llm::stream_event::ChatStreamEvent;
use crate::memory::models::MemoryTurnContext;
use crate::memory::recall;
use crate::schedule;
use crate::session::{conversation_tree, now_millis};
use crate::store::models::{
    BehaviorType, ChatRole, ConversationNode, MessageBlock, NodeStatus, ProcessToolCallDetail,
    ProcessToolStatus, SummaryItem, SummaryItemDetail, SummarySource, ToolApprovalRequest,
    ToolCallStatus, ToolCallView,
};
use crate::tools::definition::ToolCallResult;
use crate::tools::dispatch::{DispatchContext, dispatch};
use crate::tools::intent::{extract_and_strip_intent, extract_intent};
use crate::tools::registry::ToolRegistry;

/// 单次用户请求允许的最大工具往返轮次。
pub const MAX_TOOL_ROUNDS: usize = 8;
/// 审批等待上限；超时视为拒绝。
const APPROVAL_TIMEOUT: Duration = Duration::from_secs(300);
/// 传输层重试退避：最多 2 次，0.5s / 1.5s。
const RETRY_DELAYS: [Duration; 2] = [Duration::from_millis(500), Duration::from_millis(1500)];
/// 流式增量最短落库间隔；更频繁的 delta 先攒在内存里。
const PARTIAL_FLUSH_INTERVAL: Duration = Duration::from_millis(500);
/// 两次落库之间累计到该字节数时提前落库，避免长 delta 爆发时等待过久。
const PARTIAL_FLUSH_BYTES: usize = 2048;

/// 主循环需要的模型参数；`model_config_id` 与 `context_window` 供上下文压缩使用。
#[derive(Debug, Clone)]
pub struct AgentModel {
    pub model: String,
    pub temperature: f64,
    pub max_tokens: Option<i64>,
    pub context_window: i64,
    pub model_config_id: String,
    /// 厂商方言的思考参数；`None` 表示不发送。
    pub reasoning: Option<ReasoningParams>,
    /// 用户追加的请求体字段；已排除保留键。
    pub extra_params: serde_json::Map<String, serde_json::Value>,
    /// 该模型是否接受图片输入；决定文档内嵌图片内联还是降级为文本说明。
    pub allows_image: bool,
}

/// thinking 摘要 `side_task` 使用的模型目标。
#[derive(Clone)]
pub struct SummaryModelTarget {
    pub provider: Arc<dyn ChatProvider>,
    pub model: String,
    pub extra_params: serde_json::Map<String, serde_json::Value>,
}

/// 单轮 Agent 运行结果；命令层据此决定是否在回答结束后触发后台自动话题命名。
#[derive(Debug, Clone)]
pub struct AgentRunResult {
    pub status: NodeStatus,
    pub content: String,
}

pub struct AgentRun<'a> {
    pub state: &'a AppState,
    pub provider: &'a dyn ChatProvider,
    pub conversation_id: String,
    pub request_id: String,
    pub node: ConversationNode,
    pub model: AgentModel,
    /// 可选的思考摘要模型；缺省时退回到本地摘要兜底。
    pub summary_model: Option<SummaryModelTarget>,
    pub cancel: CancellationToken,
    pub sink: &'a dyn AgentEventSink,
}

/// 事件出口：生产环境是 Tauri `Channel`，测试里是可记录的假实现。
pub trait AgentEventSink: Send + Sync {
    fn emit(&self, event: ChatStreamEvent);
}

impl AgentEventSink for tauri::ipc::Channel<ChatStreamEvent> {
    fn emit(&self, event: ChatStreamEvent) {
        let _ = self.send(event);
    }
}

/// 是否到达流式增量落库阈值。
fn should_flush_streaming_partial(elapsed: Duration, pending_bytes: usize) -> bool {
    elapsed >= PARTIAL_FLUSH_INTERVAL || pending_bytes >= PARTIAL_FLUSH_BYTES
}

#[derive(Debug)]
struct PartialStreamState {
    /// 本次生成累计的全部可见文本（跨工具轮次），与前端拼接 delta 的口径一致。
    accumulated: String,
    /// 思考内容单独累计，不参与正文覆盖写。
    accumulated_reasoning: String,
    /// 流式过程中已产生的结构化消息块（多气泡 + 功能卡片）。
    blocks: Vec<MessageBlock>,
    /// 流式过程中已产生的过程摘要项。
    process_items: Vec<SummaryItem>,
    pending_bytes: usize,
    last_flush: Instant,
    writes: u64,
}

/// 在事件出口上挂载节流落库：delta 先累加，按时间/字节阈值写入 streaming 节点。
///
/// 写入失败只记日志、不打断生成，后续 delta 会再次尝试。
struct PersistingSink<'a> {
    inner: &'a dyn AgentEventSink,
    state: &'a AppState,
    conversation_id: String,
    node_id: String,
    partial: Mutex<PartialStreamState>,
}

impl<'a> PersistingSink<'a> {
    fn new(
        state: &'a AppState,
        conversation_id: &str,
        node_id: &str,
        inner: &'a dyn AgentEventSink,
    ) -> Self {
        Self {
            inner,
            state,
            conversation_id: conversation_id.to_string(),
            node_id: node_id.to_string(),
            partial: Mutex::new(PartialStreamState {
                accumulated: String::new(),
                accumulated_reasoning: String::new(),
                blocks: Vec::new(),
                process_items: Vec::new(),
                pending_bytes: 0,
                last_flush: Instant::now(),
                writes: 0,
            }),
        }
    }

    fn flush(
        state: &AppState,
        conversation_id: &str,
        node_id: &str,
        partial: &mut PartialStreamState,
    ) {
        if partial.pending_bytes == 0 {
            return;
        }
        let result = with_conversation_repo(state, conversation_id, |repo| {
            repo.update_streaming_node_content(
                conversation_id,
                node_id,
                &partial.accumulated,
                &partial.accumulated_reasoning,
                &partial.blocks,
                &partial.process_items,
            )
        });
        match result {
            Ok(()) => {
                partial.last_flush = Instant::now();
                partial.pending_bytes = 0;
                partial.writes += 1;
            }
            Err(err) => tracing::warn!(
                conversation_id = %conversation_id,
                node_id = %node_id,
                error = %err,
                "流式增量落库失败，将在下个阈值重试"
            ),
        }
    }

    /// 刷出剩余内容并返回（累计文本, 累计思考, 累计块, 累计过程项, 实际写入次数）。
    fn finish(self) -> (String, String, Vec<MessageBlock>, Vec<SummaryItem>, u64) {
        let mut partial = self
            .partial
            .into_inner()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Self::flush(
            self.state,
            &self.conversation_id,
            &self.node_id,
            &mut partial,
        );
        (
            partial.accumulated,
            partial.accumulated_reasoning,
            partial.blocks,
            partial.process_items,
            partial.writes,
        )
    }
}

impl AgentEventSink for PersistingSink<'_> {
    fn emit(&self, event: ChatStreamEvent) {
        let mut should_update = false;
        let mut delta_bytes = 0usize;
        {
            let mut partial = self
                .partial
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match &event {
                ChatStreamEvent::Delta { text } if !text.is_empty() => {
                    partial.accumulated.push_str(text);
                    delta_bytes = text.len();
                    should_update = true;
                }
                ChatStreamEvent::ReasoningDelta { text } if !text.is_empty() => {
                    partial.accumulated_reasoning.push_str(text);
                    delta_bytes = text.len();
                    should_update = true;
                }
                ChatStreamEvent::BlockStarted {
                    block_id,
                    created_at,
                } => {
                    partial.blocks.push(MessageBlock::Text {
                        id: block_id.clone(),
                        content: String::new(),
                        created_at: *created_at,
                    });
                    delta_bytes = 16;
                    should_update = true;
                }
                ChatStreamEvent::BlockDelta { block_id, text } if !text.is_empty() => {
                    if let Some(MessageBlock::Text { content, .. }) = partial
                        .blocks
                        .iter_mut()
                        .rev()
                        .find(|block| matches!(block, MessageBlock::Text { id, .. } if id == block_id))
                    {
                        content.push_str(text);
                    }
                    delta_bytes = text.len();
                    should_update = true;
                }
                ChatStreamEvent::BlockAdded { block } => {
                    partial.blocks.push(block.clone());
                    delta_bytes = 64;
                    should_update = true;
                }
                ChatStreamEvent::SummaryItemAdded { item } => {
                    partial.process_items.push(item.clone());
                    delta_bytes = 64;
                    should_update = true;
                }
                ChatStreamEvent::SummaryItemUpdated { item } => {
                    if let Some(existing) =
                        partial.process_items.iter_mut().find(|x| x.id == item.id)
                    {
                        *existing = item.clone();
                    } else {
                        partial.process_items.push(item.clone());
                    }
                    delta_bytes = 64;
                    should_update = true;
                }
                _ => {}
            }
            if should_update {
                partial.pending_bytes += delta_bytes;
                if should_flush_streaming_partial(partial.last_flush.elapsed(), partial.pending_bytes)
                {
                    Self::flush(
                        self.state,
                        &self.conversation_id,
                        &self.node_id,
                        &mut partial,
                    );
                }
            }
        }
        self.inner.emit(event);
    }
}

pub async fn run_agent(run: AgentRun<'_>) -> AppResult<AgentRunResult> {
    let AgentRun {
        state,
        provider,
        conversation_id,
        request_id,
        mut node,
        model,
        summary_model,
        cancel,
        sink,
    } = run;

    let (mut registry, toolset_sections) = build_toolsets_and_prompt(state).await;
    let process_settings = crate::commands::app::load_chat_process_settings(&state.db);
    let thinking_options = ThinkingSummaryOptions {
        strategy: process_settings.thinking_summary_strategy,
        interval: Duration::from_millis(process_settings.thinking_summary_interval_ms),
        window: Duration::from_millis(process_settings.thinking_summary_window_ms),
        model: summary_model
            .as_ref()
            .map(|target| target.model.clone())
            .unwrap_or_else(|| model.model.clone()),
        extra_params: summary_model
            .as_ref()
            .map(|target| target.extra_params.clone())
            .unwrap_or_else(|| model.extra_params.clone()),
    };
    let summary_provider = summary_model.map(|target| target.provider);

    let persisting = PersistingSink::new(state, &conversation_id, &node.id, sink);
    let outcome = drive_agent_with_process(
        state,
        provider,
        &conversation_id,
        &request_id,
        &node.id,
        &model,
        summary_provider,
        thinking_options,
        &cancel,
        &persisting,
        &mut registry,
        toolset_sections,
    )
    .await;

    // 增量落库覆盖了跨轮次的全部可见文本。
    // 正常完成/出错沿用本轮结果（与既有语义一致：助手节点只保留最终轮文本）；
    // 被停止时本轮可能只产出了增量、`outcome.content` 尚未更新，用累计文本兜底，
    // 保证强制停止后已生成内容不丢。
    let (partial_content, partial_reasoning, partial_blocks, partial_process_items, partial_writes) =
        persisting.finish();
    let final_blocks = if outcome.status == NodeStatus::Interrupted && !partial_blocks.is_empty() {
        partial_blocks
    } else {
        outcome.blocks.clone()
    };
    let final_process_items = if outcome.process_items.is_empty() && !partial_process_items.is_empty()
    {
        partial_process_items
    } else {
        outcome.process_items.clone()
    };
    let final_content = if outcome.status == NodeStatus::Interrupted && !partial_content.is_empty() {
        partial_content
    } else if outcome.content.trim().is_empty() {
        join_text_blocks(&final_blocks)
    } else {
        outcome.content.clone()
    };
    // 思考内容与正文各自兜底，停止/中断时互不覆盖。
    let final_reasoning = if outcome.reasoning.is_empty()
        || (outcome.status == NodeStatus::Interrupted && !partial_reasoning.is_empty())
    {
        partial_reasoning
    } else {
        outcome.reasoning.clone()
    };

    node.content = final_content.clone();
    node.reasoning_content = final_reasoning.clone();
    node.status = outcome.status;
    node.updated_at = now_millis();
    node.tool_calls = outcome.tool_calls.clone();
    node.blocks = final_blocks.clone();
    node.process_items = final_process_items.clone();
    node.error_message = outcome.failure.clone();
    node.generation_meta = build_generation_meta(
        &outcome.protocol_messages,
        outcome.status,
        outcome.failure.as_deref(),
        if outcome.steer_interrupted { "" } else { &outcome.content },
        outcome.steer_interrupted,
    );

    with_conversation_repo(state, &conversation_id, |repo| {
        repo.save_node(&conversation_id, &node)
    })?;

    tracing::info!(
        conversation_id = %conversation_id,
        request_id = %request_id,
        status = outcome.status.as_str(),
        tool_calls = outcome.tool_calls.len(),
        blocks = final_blocks.len(),
        process_items = final_process_items.len(),
        partial_writes,
        "生成结束"
    );

    let status = outcome.status;
    let result_content = final_content.clone();
    emit_terminal_event(
        state,
        &request_id,
        status,
        final_content,
        final_reasoning,
        outcome.failure,
        &outcome.tool_calls,
        &final_blocks,
        &final_process_items,
        sink,
    );
    Ok(AgentRunResult {
        status,
        content: result_content,
    })
}

fn join_text_blocks(blocks: &[MessageBlock]) -> String {
    blocks
        .iter()
        .filter_map(|block| match block {
            MessageBlock::Text { content, .. } if !content.trim().is_empty() => {
                Some(content.trim())
            }
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// 实现单次运行的全部轮次；结果与落库解耦，便于统一收尾。
struct RunOutcome {
    status: NodeStatus,
    content: String,
    /// 跨轮次累计的思考内容。
    reasoning: String,
    failure: Option<String>,
    tool_calls: Vec<ToolCallView>,
    blocks: Vec<MessageBlock>,
    process_items: Vec<SummaryItem>,
    protocol_messages: Vec<ChatMessage>,
    steer_interrupted: bool,
}

#[allow(clippy::too_many_arguments)]
async fn drive_agent_with_process(
    state: &AppState,
    provider: &dyn ChatProvider,
    conversation_id: &str,
    request_id: &str,
    round_id: &str,
    model: &AgentModel,
    summary_provider: Option<Arc<dyn ChatProvider>>,
    thinking_options: ThinkingSummaryOptions,
    cancel: &CancellationToken,
    sink: &dyn AgentEventSink,
    registry: &mut ToolRegistry,
    toolset_sections: Vec<crate::prompt::section::PromptSection>,
) -> RunOutcome {
    let mut outcome = RunOutcome {
        status: NodeStatus::Complete,
        content: String::new(),
        reasoning: String::new(),
        failure: None,
        tool_calls: Vec::new(),
        blocks: Vec::new(),
        process_items: Vec::new(),
        protocol_messages: Vec::new(),
        steer_interrupted: false,
    };

    let (mut summarizer, mut summary_rx) = ThinkingSummarizer::spawn(
        round_id.to_string(),
        summary_provider,
        thinking_options,
        cancel.clone(),
    );

    let context = match with_conversation_repo(state, conversation_id, |repo| {
        conversation_tree::load_context_path(repo, conversation_id)
    }) {
        Ok(context) => context,
        Err(err) => {
            outcome.status = NodeStatus::Error;
            outcome.failure = Some(err.to_string());
            return outcome;
        }
    };
    // 活跃节点就是路径末端；用它作为压缩缓存的键之一，节点变更自然失效。
    let active_node_id = context
        .last()
        .map(|node| node.id.clone())
        .unwrap_or_default();
    let memory_context = build_memory_turn_context(conversation_id, &context);
    // 提示词段落与工具清单同源：全部来自本轮各工具集返回的 ToolSet，统一按可见工具集门控。
    let prompt_context = crate::prompt::PromptContext {
        visible: registry.visible_tools(),
        toolset_sections,
    };
    let recall_block = load_recall_block(state, &memory_context).await;
    // 媒体能力在一次运行内不变：先算好，避免每轮装配都查库。
    let media_capability = if model.allows_image {
        crate::llm::prompt_builder::MediaCapability::FULL
    } else {
        crate::llm::prompt_builder::MediaCapability::TEXT_ONLY
    };
    let mut assembled = match compaction::assemble_context(
        provider,
        model,
        &state.compaction_cache,
        conversation_id,
        &active_node_id,
        &context,
        false,
        recall_block.as_deref(),
        &prompt_context,
        media_capability,
    )
    .await
    {
        Ok(assembled) => assembled,
        Err(err) => {
            outcome.status = NodeStatus::Error;
            outcome.failure = Some(err.to_string());
            return outcome;
        }
    };
    emit_compaction_events(sink, &assembled.events);

    // 本轮生成新产生的协议消息；与「历史装配结果」分开保存，便于超限时重新装配。
    let mut in_flight: Vec<ChatMessage> = Vec::new();
    let mut context_retry_used = false;

    let mut rounds = 0usize;
    loop {
        if cancel.is_cancelled() {
            outcome.status = NodeStatus::Interrupted;
            break;
        }
        let mut request_messages = assembled.messages.clone();
        request_messages.extend(in_flight.iter().cloned());
        // 每轮重新投影 tools 段：`tool_search` 会在上一轮把命中工具提升为 Direct，
        // 只算一次的话提升永远不生效（模型拿到了 schema 却调不到）。
        let tool_specs = registry.specs_with_intent();
        let tools = if tool_specs.is_empty() {
            None
        } else {
            Some(tool_specs)
        };
        let tool_choice = tools.as_ref().map(|_| "auto".to_string());
        let request = ChatRequest {
            model: model.model.clone(),
            messages: request_messages,
            temperature: model.temperature,
            max_tokens: model.max_tokens,
            stream: true,
            tools,
            tool_choice,
            reasoning: model.reasoning.clone(),
            extra_params: model.extra_params.clone(),
        };
        match stream_round(
            provider,
            request,
            cancel,
            sink,
            registry,
            round_id,
            &summarizer,
            &mut summary_rx,
            &mut outcome.process_items,
        )
        .await
        {
            RoundOutcome::Cancelled => {
                outcome.status = NodeStatus::Interrupted;
                break;
            }
            RoundOutcome::Failed {
                error,
                partial_text,
                partial_reasoning,
                produced_output,
            } => {
                // 上下文超限且本轮尚无增量：强制摘要压缩后重试一次，与传输层重试互不影响。
                if !context_retry_used
                    && !produced_output
                    && compaction::is_context_limit_error(&error)
                {
                    context_retry_used = true;
                    match compaction::assemble_context(
                        provider,
                        model,
                        &state.compaction_cache,
                        conversation_id,
                        &active_node_id,
                        &context,
                        true,
                        recall_block.as_deref(),
                        &prompt_context,
                        media_capability,
                    )
                    .await
                    {
                        Ok(reassembled) => {
                            emit_compaction_events(sink, &reassembled.events);
                            assembled = reassembled;
                            continue;
                        }
                        Err(reassemble_err) => {
                            outcome.failure = Some(reassemble_err.to_string());
                            outcome.status = NodeStatus::Error;
                            break;
                        }
                    }
                }
                outcome.content = partial_text;
                if !partial_reasoning.is_empty() {
                    outcome.reasoning.push_str(&partial_reasoning);
                }
                outcome.failure = Some(error.to_string());
                outcome.status = NodeStatus::Error;
                break;
            }
            RoundOutcome::Assistant {
                content,
                reasoning,
                tool_calls,
                text_block,
            } => {
                if let Some(block) = text_block {
                    outcome.blocks.push(block);
                }
                // 终态工具（`stop_turn_on_success`）声明在 ToolDefinition 上，调用方不按
                // server_id 或工具名分支。
                let stop_turn_only = !tool_calls.is_empty()
                    && tool_calls.iter().all(|call| {
                        registry
                            .resolve(&call.name)
                            .map(|definition| definition.stop_turn_on_success)
                            .unwrap_or(false)
                    });
                let round_content_non_empty = !content.trim().is_empty();
                if !stop_turn_only || round_content_non_empty {
                    outcome.content = content.clone();
                }
                outcome.reasoning.push_str(&reasoning);
                if tool_calls.is_empty() {
                    break;
                }
                let assistant_message = ChatMessage {
                    role: ChatRole::Assistant,
                    content: if content.is_empty() {
                        None
                    } else {
                        Some(content)
                    },
                    media: Vec::new(),
                    tool_calls: Some(tool_calls.clone()),
                    tool_call_id: None,
                };
                in_flight.push(assistant_message.clone());
                outcome.protocol_messages.push(assistant_message);

                let blocks_before_stage = outcome.blocks.len();
                let stage = run_tool_stage(
                    state,
                    registry,
                    request_id,
                    conversation_id,
                    round_id,
                    &memory_context,
                    cancel,
                    sink,
                    &tool_calls,
                    &mut in_flight,
                    &mut outcome.protocol_messages,
                    &mut outcome.tool_calls,
                    &mut outcome.blocks,
                    &mut outcome.process_items,
                    &mut summary_rx,
                )
                .await;
                if stage == ToolStageEnd::Stopped {
                    outcome.status = NodeStatus::Interrupted;
                    break;
                }
                // 有工具被拒绝或执行失败时，即使全是终态工具也不能直接结束本轮：
                // 模型需要拿到「已拒绝 / 失败」的事实，才能给用户一个明确的回执，
                // 否则正文会停在「准备删除…」，用户误以为已经执行。
                // 判断与注释原先不一致（只看 Denied），这里补上 Error。
                let round_ids: std::collections::HashSet<&str> =
                    tool_calls.iter().map(|call| call.id.as_str()).collect();
                let has_unsettled_call = outcome
                    .tool_calls
                    .iter()
                    .filter(|view| round_ids.contains(view.id.as_str()))
                    .any(|view| {
                        matches!(
                            view.status,
                            ToolCallStatus::Denied | ToolCallStatus::Error
                        )
                    });
                // 终态工具（`stop_turn_on_success`）成功即收尾：本轮已产出面向用户的文本
                // （模型正文，或工具产生的文本块，例如 send_message_to_user），且没有被拒/失败的调用。
                // 正文与文本块都为空时继续请求模型生成正式回答；失败/被拒时必须回灌模型补回执。
                let produced_text_block = outcome.blocks[blocks_before_stage..].iter().any(|block| {
                    matches!(
                        block,
                        MessageBlock::Text { content, .. } if !content.trim().is_empty()
                    )
                });
                let has_user_text = round_content_non_empty || produced_text_block;
                if stop_turn_only && has_user_text && !has_unsettled_call {
                    outcome.status = NodeStatus::Complete;
                    break;
                }

                // 「待发送」让位点：只在工具结果全部落进 protocol_messages 之后停步，
                // 既不切断工具协议对，也避开 MAX_TOOL_ROUNDS 误报 Error。
                if state.generation.is_steer_requested(request_id) {
                    outcome.status = NodeStatus::Interrupted;
                    outcome.steer_interrupted = true;
                    break;
                }

                rounds += 1;
                if rounds >= MAX_TOOL_ROUNDS {
                    outcome.status = NodeStatus::Error;
                    outcome.failure = Some(format!("工具调用轮次超过上限（{MAX_TOOL_ROUNDS}）"));
                    break;
                }
            }
        }
    }
    if outcome.status == NodeStatus::Complete {
        summarizer.finish().await;
    } else {
        summarizer.cancel_now();
    }
    drain_thinking_summaries(&mut summary_rx, sink, &mut outcome.process_items);
    if outcome.status == NodeStatus::Complete {
        emit_final_overall_intent_summary(round_id, &mut outcome, sink);
    }
    outcome
}

fn resolve_round_overall_intent(
    tool_calls: &[ToolCallView],
    process_items: &[SummaryItem],
) -> Option<String> {
    // 优先使用 send_message_to_user 显式提交的整体行动意图（取最后一次）。
    if let Some(intent) = tool_calls
        .iter()
        .rev()
        .filter(|view| {
            view.server_id == crate::tools::definition::BuiltinProvider::Ui.server_id()
                && view.tool_name == crate::tools::builtin::ui::TOOL_SEND_MESSAGE_TO_USER
        })
        .find_map(|view| {
            view.intent
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
    {
        return Some(intent);
    }
    // 其次回退到防御性解析出的正文显式意图（不含默认兜底文案）。
    process_items
        .iter()
        .rev()
        .filter(|item| item.source == SummarySource::AssistantText)
        .find_map(|item| {
            item.intent
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
}

/// 最终摘要态使用不带「正在」进行时前缀的动宾短语（例如「正在回复用户的测试消息」→「回复用户的测试消息」）。
fn normalize_final_intent(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("正在") {
        let cleaned = rest.trim();
        if cleaned.chars().count() >= 2 {
            return cleaned.to_string();
        }
    }
    trimmed.to_string()
}

/// 在轮次正常结束时追加（或复用末尾已匹配的）本轮整体行动意图，作为摘要行最终状态。
fn emit_final_overall_intent_summary(
    round_id: &str,
    outcome: &mut RunOutcome,
    sink: &dyn AgentEventSink,
) {
    if outcome.content.trim().is_empty()
        && outcome.blocks.is_empty()
        && outcome.process_items.is_empty()
    {
        return;
    }
    let final_intent = resolve_round_overall_intent(&outcome.tool_calls, &outcome.process_items)
        .map(|raw| normalize_final_intent(&raw))
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "已完成回复".to_string());
    let already_final = outcome.process_items.last().is_some_and(|item| {
        item.source == SummarySource::AssistantText && item.text.trim() == final_intent
    });
    if already_final {
        return;
    }
    let final_content = if outcome.content.trim().is_empty() {
        join_text_blocks(&outcome.blocks)
    } else {
        outcome.content.clone()
    };
    let final_item = SummaryItem {
        id: format!("sum_final_{round_id}"),
        round_id: round_id.to_string(),
        text: final_intent.clone(),
        behavior: BehaviorType::OutputText,
        intent: Some(final_intent.clone()),
        icon: Some("message-circle".to_string()),
        source: SummarySource::AssistantText,
        detail: Some(SummaryItemDetail {
            thinking: None,
            thinking_nav: Vec::new(),
            main_content: (!final_content.trim().is_empty()).then_some(final_content),
            tool_calling: Some(ProcessToolCallDetail {
                tool_call_id: None,
                name: "assistant_text".to_string(),
                server_id: Some(crate::tools::definition::BuiltinProvider::Ui.server_id()),
                intent: Some(final_intent),
                args: None,
                result: None,
                status: Some(ProcessToolStatus::Success),
                error_message: None,
            }),
        }),
        created_at: now_millis(),
    };
    upsert_summary_item(final_item, sink, &mut outcome.process_items);
}

fn upsert_summary_item(
    item: SummaryItem,
    sink: &dyn AgentEventSink,
    process_items: &mut Vec<SummaryItem>,
) {
    if let Some(existing) = process_items.iter_mut().find(|entry| entry.id == item.id) {
        *existing = item.clone();
        sink.emit(ChatStreamEvent::SummaryItemUpdated { item });
    } else {
        process_items.push(item.clone());
        sink.emit(ChatStreamEvent::SummaryItemAdded { item });
    }
}

fn drain_thinking_summaries(
    summary_rx: &mut mpsc::UnboundedReceiver<SummaryItem>,
    sink: &dyn AgentEventSink,
    process_items: &mut Vec<SummaryItem>,
) {
    while let Ok(item) = summary_rx.try_recv() {
        upsert_summary_item(item, sink, process_items);
    }
}

fn build_memory_turn_context(conversation_id: &str, path: &[ConversationNode]) -> MemoryTurnContext {
    let last_user = path
        .iter()
        .rev()
        .find(|node| node.role == ChatRole::User);
    MemoryTurnContext {
        conversation_id: conversation_id.to_string(),
        user_node_id: last_user.map(|node| node.id.clone()),
        user_content: last_user
            .map(|node| node.content.clone())
            .unwrap_or_default(),
        attachments: last_user
            .map(|node| node.attachments.clone())
            .unwrap_or_default(),
    }
}

/// 读取自动召回开关并生成召回块。
///
/// **自动召回与内置记忆库停用解耦**：停用只移除 AI 的记忆工具与记忆规则，
/// 不影响「按开关注入只读参考」的能力。用户想只读注入、不让 AI 写入时正好用这个组合。
/// 任何失败都只降级为不注入，不阻塞生成。
async fn load_recall_block(state: &AppState, context: &MemoryTurnContext) -> Option<String> {
    match state.memory.get_settings(&state.db) {
        Ok(settings) if settings.auto_recall_enabled => {}
        Ok(_) => return None,
        Err(err) => {
            tracing::warn!(
                conversation_id = %context.conversation_id,
                error = %err,
                "读取记忆设置失败，本轮跳过自动召回"
            );
            return None;
        }
    }
    match recall::build_recall_block(&state.memory, &state.db, &context.user_content).await {
        Ok(block) => block,
        Err(err) => {
            tracing::warn!(
                conversation_id = %context.conversation_id,
                error = %err,
                "自动召回失败，本轮不注入记忆"
            );
            None
        }
    }
}

fn emit_compaction_events(sink: &dyn AgentEventSink, events: &[CompactionEvent]) {
    for event in events {
        sink.emit(ChatStreamEvent::ContextCompacted {
            kind: event.kind,
            saved_tokens: event.saved_tokens,
        });
    }
}

enum RoundOutcome {
    Assistant {
        content: String,
        reasoning: String,
        tool_calls: Vec<ProviderToolCall>,
        text_block: Option<MessageBlock>,
    },
    Failed {
        error: AppError,
        partial_text: String,
        partial_reasoning: String,
        /// 本轮是否已产出文本、思考或工具调用分片；只有未产出时才允许换压缩策略重试。
        produced_output: bool,
    },
    Cancelled,
}

struct ToolCallSlot {
    index: usize,
    id: String,
    model_name: String,
    arguments: String,
    started: bool,
}

fn slot_for(slots: &mut Vec<ToolCallSlot>, index: usize, id: Option<String>) -> &mut ToolCallSlot {
    if let Some(position) = slots.iter().position(|slot| slot.index == index) {
        return &mut slots[position];
    }
    slots.push(ToolCallSlot {
        index,
        id: id
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| format!("call_{}", uuid::Uuid::new_v4())),
        model_name: String::new(),
        arguments: String::new(),
        started: false,
    });
    slots.last_mut().expect("刚插入的工具调用必然存在")
}

fn resolve_names(registry: &ToolRegistry, model_name: &str) -> (String, String) {
    match registry.resolve(model_name) {
        Some(definition) => (definition.server_id.clone(), definition.tool_name.clone()),
        None => (String::new(), model_name.to_string()),
    }
}

fn emit_tool_call_started(
    slot: &mut ToolCallSlot,
    registry: &ToolRegistry,
    sink: &dyn AgentEventSink,
    force: bool,
) {
    if slot.started || (slot.model_name.is_empty() && !force) {
        return;
    }
    let (server_id, tool_name) = resolve_names(registry, &slot.model_name);
    slot.started = true;
    sink.emit(ChatStreamEvent::ToolCallStarted {
        tool_call_id: slot.id.clone(),
        server_id,
        tool_name,
    });
}

/// 流式采样一轮；仅在尚未产出任何增量时重试传输层错误。
#[allow(clippy::too_many_arguments)]
async fn stream_round(
    provider: &dyn ChatProvider,
    request: ChatRequest,
    cancel: &CancellationToken,
    sink: &dyn AgentEventSink,
    registry: &ToolRegistry,
    round_id: &str,
    summarizer: &ThinkingSummarizer,
    summary_rx: &mut mpsc::UnboundedReceiver<SummaryItem>,
    process_items: &mut Vec<SummaryItem>,
) -> RoundOutcome {
    let mut retry_index = 0usize;
    'attempt: loop {
        let stream =
            match send_stream_with_retry(provider, &request, cancel, &mut retry_index).await {
                StreamOpen::Open(stream) => stream,
                StreamOpen::Retrying => continue 'attempt,
                StreamOpen::Cancelled => return RoundOutcome::Cancelled,
                StreamOpen::Failed(err) => {
                    return RoundOutcome::Failed {
                        error: err,
                        partial_text: String::new(),
                        partial_reasoning: String::new(),
                        produced_output: false,
                    };
                }
            };

        let mut content = String::new();
        let mut reasoning = String::new();
        let mut slots: Vec<ToolCallSlot> = Vec::new();
        let mut saw_increment = false;
        let mut active_text_block: Option<(String, i64)> = None;
        let mut active_text_summary_id: Option<String> = None;
        match consume_stream(
            stream,
            cancel,
            sink,
            registry,
            round_id,
            summarizer,
            summary_rx,
            process_items,
            &mut content,
            &mut reasoning,
            &mut slots,
            &mut saw_increment,
            &mut active_text_block,
            &mut active_text_summary_id,
        )
        .await
        {
            ConsumeOutcome::Completed => {
                return finish_round(
                    content,
                    reasoning,
                    slots,
                    registry,
                    sink,
                    round_id,
                    active_text_block,
                    active_text_summary_id,
                    process_items,
                );
            }
            ConsumeOutcome::Cancelled => return RoundOutcome::Cancelled,
            ConsumeOutcome::Failed(err) => {
                if !saw_increment
                    && retry_index < RETRY_DELAYS.len()
                    && is_retryable_llm_error(&err)
                {
                    if !wait_retry_delay(cancel, retry_index).await {
                        return RoundOutcome::Cancelled;
                    }
                    retry_index += 1;
                    continue 'attempt;
                }
                return RoundOutcome::Failed {
                    error: err,
                    partial_text: content,
                    partial_reasoning: reasoning,
                    produced_output: saw_increment,
                };
            }
        }
    }
}

enum StreamOpen {
    Open(ChatEventStream),
    Retrying,
    Failed(AppError),
    Cancelled,
}

/// 发起流式请求；仅在网络/429/5xx 且在重试次数内时退避后重试。
async fn send_stream_with_retry(
    provider: &dyn ChatProvider,
    request: &ChatRequest,
    cancel: &CancellationToken,
    retry_index: &mut usize,
) -> StreamOpen {
    match provider.send_stream(request.clone()).await {
        Ok(stream) => StreamOpen::Open(stream),
        Err(err) if *retry_index < RETRY_DELAYS.len() && is_retryable_llm_error(&err) => {
            if wait_retry_delay(cancel, *retry_index).await {
                *retry_index += 1;
                StreamOpen::Retrying
            } else {
                StreamOpen::Cancelled
            }
        }
        Err(err) => StreamOpen::Failed(err),
    }
}

enum ConsumeOutcome {
    Completed,
    Failed(AppError),
    Cancelled,
}

#[allow(clippy::too_many_arguments)]
async fn consume_stream(
    mut stream: ChatEventStream,
    cancel: &CancellationToken,
    sink: &dyn AgentEventSink,
    registry: &ToolRegistry,
    round_id: &str,
    summarizer: &ThinkingSummarizer,
    summary_rx: &mut mpsc::UnboundedReceiver<SummaryItem>,
    process_items: &mut Vec<SummaryItem>,
    content: &mut String,
    reasoning: &mut String,
    slots: &mut Vec<ToolCallSlot>,
    saw_increment: &mut bool,
    active_text_block: &mut Option<(String, i64)>,
    active_text_summary_id: &mut Option<String>,
) -> ConsumeOutcome {
    let mut in_reasoning = false;
    let mut intent_parser = IntentPrefixParser::new();
    let mut pending_text_intent: Option<String> = None;
    loop {
        let next = tokio::select! {
            biased;
            _ = cancel.cancelled() => return ConsumeOutcome::Cancelled,
            Some(item) = summary_rx.recv() => {
                upsert_summary_item(item, sink, process_items);
                continue;
            }
            next = stream.next() => next,
        };
        match next {
            Some(Ok(ProviderEvent::TextDelta(raw_text))) => {
                if raw_text.is_empty() {
                    continue;
                }
                if in_reasoning {
                    in_reasoning = false;
                    summarizer.flush_segment();
                }
                *saw_increment = true;
                let parsed = intent_parser.push(&raw_text);
                if let Some(intent) = parsed.intent {
                    pending_text_intent = Some(intent);
                }
                if parsed.text.is_empty() {
                    continue;
                }
                emit_assistant_text_chunk(
                    parsed.text,
                    round_id,
                    sink,
                    content,
                    process_items,
                    active_text_block,
                    active_text_summary_id,
                    &mut pending_text_intent,
                );
            }
            Some(Ok(ProviderEvent::ReasoningDelta(text))) => {
                if text.is_empty() {
                    continue;
                }
                in_reasoning = true;
                *saw_increment = true;
                reasoning.push_str(&text);
                summarizer.push_delta(&text);
                sink.emit(ChatStreamEvent::ReasoningDelta { text });
            }
            Some(Ok(ProviderEvent::ToolCallDelta {
                index,
                id,
                name,
                arguments_fragment,
            })) => {
                if in_reasoning {
                    in_reasoning = false;
                    summarizer.flush_segment();
                }
                let flushed = intent_parser.finish();
                if !flushed.is_empty() {
                    emit_assistant_text_chunk(
                        flushed,
                        round_id,
                        sink,
                        content,
                        process_items,
                        active_text_block,
                        active_text_summary_id,
                        &mut pending_text_intent,
                    );
                }
                *saw_increment = true;
                let slot = slot_for(slots, index, id);
                if let Some(name) = name {
                    slot.model_name.push_str(&name);
                }
                if let Some(fragment) = arguments_fragment {
                    slot.arguments.push_str(&fragment);
                }
                emit_tool_call_started(slot, registry, sink, false);
            }
            Some(Ok(ProviderEvent::Completed { .. })) | None => {
                let flushed = intent_parser.finish();
                if !flushed.is_empty() {
                    emit_assistant_text_chunk(
                        flushed,
                        round_id,
                        sink,
                        content,
                        process_items,
                        active_text_block,
                        active_text_summary_id,
                        &mut pending_text_intent,
                    );
                }
                if in_reasoning {
                    summarizer.flush_segment();
                }
                return ConsumeOutcome::Completed;
            }
            Some(Err(err)) => return ConsumeOutcome::Failed(err),
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn emit_assistant_text_chunk(
    text: String,
    round_id: &str,
    sink: &dyn AgentEventSink,
    content: &mut String,
    process_items: &mut Vec<SummaryItem>,
    active_text_block: &mut Option<(String, i64)>,
    active_text_summary_id: &mut Option<String>,
    pending_text_intent: &mut Option<String>,
) {
    if active_text_block.is_none() {
        let block_id = format!("blk_{}", uuid::Uuid::new_v4());
        let created_at = now_millis();
        *active_text_block = Some((block_id.clone(), created_at));
        sink.emit(ChatStreamEvent::BlockStarted {
            block_id,
            created_at,
        });
        let summary_id = format!("sum_{}", uuid::Uuid::new_v4());
        let explicit_intent = pending_text_intent
            .take()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let summary_text = explicit_intent.clone().unwrap_or_else(|| {
            fallback_tool_intent(None, crate::tools::builtin::ui::TOOL_SEND_MESSAGE_TO_USER)
        });
        let summary_item = SummaryItem {
            id: summary_id.clone(),
            round_id: round_id.to_string(),
            text: summary_text,
            behavior: BehaviorType::OutputText,
            intent: explicit_intent.clone(),
            icon: Some("message-circle".to_string()),
            source: SummarySource::AssistantText,
            detail: Some(SummaryItemDetail {
                thinking: None,
                thinking_nav: Vec::new(),
                main_content: Some(String::new()),
                tool_calling: Some(ProcessToolCallDetail {
                    tool_call_id: None,
                    name: "assistant_text".to_string(),
                    server_id: Some(crate::tools::definition::BuiltinProvider::Ui.server_id()),
                    intent: explicit_intent,
                    args: None,
                    result: None,
                    status: Some(ProcessToolStatus::Running),
                    error_message: None,
                }),
            }),
            created_at,
        };
        *active_text_summary_id = Some(summary_id);
        process_items.push(summary_item.clone());
        sink.emit(ChatStreamEvent::SummaryItemAdded { item: summary_item });
    }
    content.push_str(&text);
    if let Some((block_id, _)) = active_text_block.as_ref() {
        sink.emit(ChatStreamEvent::BlockDelta {
            block_id: block_id.clone(),
            text: text.clone(),
        });
    }
    sink.emit(ChatStreamEvent::Delta { text });
}

/// 结束本轮：补齐 Started、统一发 Ready、回写正文输出摘要，并产出协议层完整调用。
#[allow(clippy::too_many_arguments)]
fn finish_round(
    content: String,
    reasoning: String,
    mut slots: Vec<ToolCallSlot>,
    registry: &ToolRegistry,
    sink: &dyn AgentEventSink,
    round_id: &str,
    active_text_block: Option<(String, i64)>,
    active_text_summary_id: Option<String>,
    process_items: &mut [SummaryItem],
) -> RoundOutcome {
    let text_block = active_text_block.and_then(|(id, created_at)| {
        if content.trim().is_empty() {
            None
        } else {
            Some(MessageBlock::Text {
                id,
                content: content.clone(),
                created_at,
            })
        }
    });
    if let Some(summary_id) = active_text_summary_id
        && let Some(item) = process_items.iter_mut().find(|item| item.id == summary_id)
    {
        item.round_id = round_id.to_string();
        if let Some(detail) = item.detail.as_mut() {
            detail.main_content = Some(content.clone());
            if let Some(tc) = detail.tool_calling.as_mut() {
                tc.status = Some(ProcessToolStatus::Success);
            }
        }
        sink.emit(ChatStreamEvent::SummaryItemUpdated { item: item.clone() });
    }
    slots.sort_by_key(|slot| slot.index);
    let mut tool_calls = Vec::with_capacity(slots.len());
    for slot in slots.iter_mut() {
        emit_tool_call_started(slot, registry, sink, true);
        let intent = extract_intent(&slot.arguments);
        sink.emit(ChatStreamEvent::ToolCallReady {
            tool_call_id: slot.id.clone(),
            arguments_json: slot.arguments.clone(),
            intent,
        });
        tool_calls.push(ProviderToolCall {
            id: slot.id.clone(),
            name: slot.model_name.clone(),
            arguments: slot.arguments.clone(),
        });
    }
    RoundOutcome::Assistant {
        content,
        reasoning,
        tool_calls,
        text_block,
    }
}

fn wait_retry_delay(
    cancel: &CancellationToken,
    retry_index: usize,
) -> impl std::future::Future<Output = bool> + '_ {
    let delay = RETRY_DELAYS[retry_index];
    async move {
        tokio::select! {
            _ = cancel.cancelled() => false,
            _ = tokio::time::sleep(delay) => true,
        }
    }
}

/// 只对网络错误与 429 / 5xx 重试；协议与 4xx 语义错误直接上报。
fn is_retryable_llm_error(error: &AppError) -> bool {
    let AppError::Llm(message) = error else {
        return false;
    };
    if let Some(status) = http_status_code(message) {
        return status == 429 || (500..=599).contains(&status);
    }
    let lower = message.to_lowercase();
    [
        "网络",
        "connection",
        "connect",
        "timeout",
        "超时",
        "dns",
        "eof",
        "reset",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
}

fn http_status_code(message: &str) -> Option<u16> {
    let rest = message.split("HTTP ").nth(1)?;
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    digits.parse().ok()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ToolStageEnd {
    Continue,
    Stopped,
}

#[allow(clippy::too_many_arguments)]
async fn run_tool_stage(
    state: &AppState,
    registry: &mut ToolRegistry,
    request_id: &str,
    conversation_id: &str,
    round_id: &str,
    memory_context: &MemoryTurnContext,
    cancel: &CancellationToken,
    sink: &dyn AgentEventSink,
    calls: &[ProviderToolCall],
    messages: &mut Vec<ChatMessage>,
    protocol_messages: &mut Vec<ChatMessage>,
    tool_views: &mut Vec<ToolCallView>,
    blocks: &mut Vec<MessageBlock>,
    process_items: &mut Vec<SummaryItem>,
    summary_rx: &mut mpsc::UnboundedReceiver<SummaryItem>,
) -> ToolStageEnd {
    for call in calls {
        drain_thinking_summaries(summary_rx, sink, process_items);
        if cancel.is_cancelled() {
            return ToolStageEnd::Stopped;
        }

        // 定义从注册表取：来源、审批策略、收尾语义都在里面，调用方不再按 server_id 分支。
        let definition = registry.resolve(&call.name).cloned();
        let server_id = definition
            .as_ref()
            .map(|definition| definition.server_id.clone())
            .unwrap_or_default();
        let tool_name = definition
            .as_ref()
            .map(|definition| definition.tool_name.clone())
            .unwrap_or_else(|| call.name.clone());
        let approval_spec = definition
            .as_ref()
            .map(|definition| definition.approval)
            .unwrap_or(crate::tools::ToolApprovalSpec::ASK);

        let (intent, stripped_arguments) = extract_and_strip_intent(&call.arguments);
        let summary_text = intent
            .clone()
            .unwrap_or_else(|| fallback_tool_intent(definition.as_ref(), &tool_name));
        let (behavior, icon) = match definition.as_ref() {
            Some(definition) => classify_tool_behavior(definition),
            None => (BehaviorType::Connector, Some("plug".to_string())),
        };
        // 消息工具的摘要按「助手正文」归类，其余工具按「工具调用」归类。
        let is_message_tool = definition.as_ref().is_some_and(|definition| {
            definition.server_id == crate::tools::BuiltinProvider::Ui.server_id()
                && definition.tool_name == crate::tools::builtin::ui::TOOL_SEND_MESSAGE_TO_USER
        });
        let summary_source = if is_message_tool {
            SummarySource::AssistantText
        } else {
            SummarySource::ToolCalling
        };
        let started_at = now_millis();
        let parsed_args = serde_json::from_str::<serde_json::Value>(&stripped_arguments).ok();
        let summary_id = format!("sum_{}", uuid::Uuid::new_v4());
        let mut summary_item = SummaryItem {
            id: summary_id.clone(),
            round_id: round_id.to_string(),
            text: summary_text,
            behavior,
            intent: intent.clone(),
            icon,
            source: summary_source,
            detail: Some(SummaryItemDetail {
                thinking: None,
                thinking_nav: Vec::new(),
                main_content: None,
                tool_calling: Some(ProcessToolCallDetail {
                    tool_call_id: Some(call.id.clone()),
                    name: if tool_name.is_empty() {
                        call.name.clone()
                    } else {
                        tool_name.clone()
                    },
                    server_id: Some(server_id.clone()),
                    intent: intent.clone(),
                    args: parsed_args,
                    result: None,
                    status: Some(ProcessToolStatus::Running),
                    error_message: None,
                }),
            }),
            created_at: started_at,
        };
        process_items.push(summary_item.clone());
        sink.emit(ChatStreamEvent::SummaryItemAdded {
            item: summary_item.clone(),
        });

        let can_allow_always = crate::tools::approval::can_persist_allow(approval_spec);
        let mut view = ToolCallView {
            id: call.id.clone(),
            server_id: server_id.clone(),
            tool_name: tool_name.clone(),
            model_name: call.name.clone(),
            arguments_json: call.arguments.clone(),
            intent: intent.clone(),
            status: ToolCallStatus::Running,
            result_preview: None,
            error_message: None,
            approval_summary: None,
            approval_requested_at: None,
            approval_resolved_at: None,
            // 强制逐次审批的声明随轨迹持久化：前端据此隐藏「始终允许」，
            // 不再靠 serverId 猜是哪个工具。
            always_ask: approval_spec.always_ask,
            can_allow_always,
            started_at,
            finished_at: None,
        };

        // 审批完全由工具声明的 `ToolApprovalSpec` 决定：
        // `always_ask` 忽略长期规则、`needs_approval=false` 直接放行。
        let decision = match crate::tools::approval::decide(state, &call.name, approval_spec) {
            crate::tools::approval::ApprovalOutcome::Skip => ToolApprovalDecision::AllowOnce,
            crate::tools::approval::ApprovalOutcome::Deny => ToolApprovalDecision::Deny,
            crate::tools::approval::ApprovalOutcome::Ask => {
                view.status = ToolCallStatus::AwaitingApproval;
                // 只有内置记忆/日程工具才能查询本地业务库生成审批摘要：
                // 外部 MCP / 脚本同名工具不得跨来源串台读取本地记录。
                let summary = match server_id.as_str() {
                    "builtin-memory" => {
                        state
                            .memory
                            .approval_summary(&state.db, &tool_name, &stripped_arguments)
                    }
                    "builtin-schedule" => schedule::service::approval_summary(
                        &state.db,
                        &tool_name,
                        &stripped_arguments,
                    ),
                    _ => None,
                };
                // 摘要写进工具轨迹并随节点持久化：历史回放时仍能显示删了什么。
                view.approval_summary = summary.clone();
                view.approval_requested_at = Some(now_millis());
                update_tool_summary_item(&mut summary_item, &view, process_items, sink);
                sink.emit(ChatStreamEvent::ToolApprovalRequired {
                    tool_call_id: call.id.clone(),
                    server_id: server_id.clone(),
                    tool_name: tool_name.clone(),
                    arguments_json: call.arguments.clone(),
                    summary: summary.clone(),
                    can_allow_always,
                });
                let decision = state
                    .approvals
                    .wait_for_decision(
                        ToolApprovalRequest {
                            request_id: request_id.to_string(),
                            tool_call_id: call.id.clone(),
                            conversation_id: conversation_id.to_string(),
                            server_id: server_id.clone(),
                            tool_name: tool_name.clone(),
                            arguments_json: call.arguments.clone(),
                            summary,
                            can_allow_always,
                        },
                        call.name.clone(),
                        approval_spec,
                        APPROVAL_TIMEOUT,
                        cancel.clone(),
                    )
                    .await;
                view.approval_resolved_at = Some(now_millis());
                decision
            }
        };
        let decision = crate::tools::approval::coerce_decision(approval_spec, decision);

        if cancel.is_cancelled() {
            view.status = ToolCallStatus::Cancelled;
            update_tool_summary_item(&mut summary_item, &view, process_items, sink);
            return stop_with_cancelled_tool(
                view,
                call,
                sink,
                messages,
                protocol_messages,
                tool_views,
            );
        }

        let result = match decision {
            ToolApprovalDecision::Deny => {
                view.status = ToolCallStatus::Denied;
                // 拒绝原因写进 error_message，卡片不必再靠状态推断。
                view.error_message = Some("用户拒绝执行该工具".to_string());
                ToolCallResult::failure(format!("用户拒绝执行该工具（{}）", call.id))
            }
            ToolApprovalDecision::AllowOnce | ToolApprovalDecision::AlwaysAllow => {
                let executed = match definition.as_ref() {
                    Some(definition) => {
                        let arguments =
                            serde_json::from_str::<serde_json::Value>(&stripped_arguments)
                                .unwrap_or(serde_json::Value::Null);
                        let context = DispatchContext {
                            state,
                            memory_context,
                            call_depth: 0,
                            script_stack: Vec::new(),
                        };
                        tokio::select! {
                            result = dispatch(&context, registry, definition, arguments) => Some(result),
                            _ = cancel.cancelled() => None,
                        }
                    }
                    None => Some(ToolCallResult::failure(format!(
                        "未知工具: {}",
                        call.name
                    ))),
                };
                match executed {
                    Some(result) => result,
                    None => {
                        view.status = ToolCallStatus::Cancelled;
                        update_tool_summary_item(&mut summary_item, &view, process_items, sink);
                        return stop_with_cancelled_tool(
                            view,
                            call,
                            sink,
                            messages,
                            protocol_messages,
                            tool_views,
                        );
                    }
                }
            }
        };

        // UI 工具在回填文本之外还会产出一个消息块，由这里统一追加。
        if let Some(block) = result.block.clone() {
            if let MessageBlock::Text { ref content, .. } = block
                && let Some(detail) = summary_item.detail.as_mut()
            {
                detail.main_content = Some(content.clone());
            }
            blocks.push(block.clone());
            sink.emit(ChatStreamEvent::BlockAdded { block });
        }

        view.finished_at = Some(now_millis());
        if decision != ToolApprovalDecision::Deny {
            if result.is_error {
                view.status = ToolCallStatus::Error;
                view.error_message = Some(result.content.clone());
            } else {
                view.status = ToolCallStatus::Success;
                view.result_preview = Some(result.content.clone());
            }
        }
        update_tool_summary_item(&mut summary_item, &view, process_items, sink);
        sink.emit(ChatStreamEvent::ToolCallFinished {
            tool_call_id: call.id.clone(),
            status: view.status,
            result_preview: view.result_preview.clone(),
            error_message: view.error_message.clone(),
        });
        push_tool_message(messages, protocol_messages, call, result.content);
        tool_views.push(view);
        drain_thinking_summaries(summary_rx, sink, process_items);
    }
    ToolStageEnd::Continue
}

fn update_tool_summary_item(
    summary_item: &mut SummaryItem,
    view: &ToolCallView,
    process_items: &mut [SummaryItem],
    sink: &dyn AgentEventSink,
) {
    if let Some(detail) = summary_item.detail.as_mut()
        && let Some(tc) = detail.tool_calling.as_mut()
    {
        tc.status = Some(ProcessToolStatus::from(view.status));
        tc.error_message = view.error_message.clone();
        tc.result = view.result_preview.as_deref().map(|preview| {
            serde_json::from_str::<serde_json::Value>(preview)
                .unwrap_or_else(|_| serde_json::Value::String(preview.to_string()))
        });
    }
    if let Some(slot) = process_items.iter_mut().find(|item| item.id == summary_item.id) {
        *slot = summary_item.clone();
    }
    sink.emit(ChatStreamEvent::SummaryItemUpdated {
        item: summary_item.clone(),
    });
}


fn stop_with_cancelled_tool(
    mut view: ToolCallView,
    call: &ProviderToolCall,
    sink: &dyn AgentEventSink,
    messages: &mut Vec<ChatMessage>,
    protocol_messages: &mut Vec<ChatMessage>,
    tool_views: &mut Vec<ToolCallView>,
) -> ToolStageEnd {
    view.status = ToolCallStatus::Cancelled;
    view.finished_at = Some(now_millis());
    sink.emit(ChatStreamEvent::ToolCallFinished {
        tool_call_id: view.id.clone(),
        status: view.status,
        result_preview: None,
        error_message: None,
    });
    push_tool_message(
        messages,
        protocol_messages,
        call,
        format!("工具调用已取消（{}）", call.id),
    );
    tool_views.push(view);
    ToolStageEnd::Stopped
}

fn push_tool_message(
    messages: &mut Vec<ChatMessage>,
    protocol_messages: &mut Vec<ChatMessage>,
    call: &ProviderToolCall,
    content: String,
) {
    let message = ChatMessage {
        role: ChatRole::Tool,
        content: Some(content),
        media: Vec::new(),
        tool_calls: None,
        tool_call_id: Some(call.id.clone()),
    };
    messages.push(message.clone());
    protocol_messages.push(message);
}

fn protocol_message_to_json(message: &ChatMessage) -> serde_json::Value {
    json!({
        "role": message.role.as_str(),
        "content": message.content,
        "tool_calls": message.tool_calls.as_ref().map(|calls| {
            calls
                .iter()
                .map(|call| json!({
                    "id": call.id,
                    "name": call.name,
                    "arguments": call.arguments,
                }))
                .collect::<Vec<_>>()
        }),
        "tool_call_id": message.tool_call_id,
    })
}

fn build_generation_meta(
    protocol_messages: &[ChatMessage],
    status: NodeStatus,
    failure: Option<&str>,
    final_content: &str,
    steered: bool,
) -> serde_json::Value {
    let mut meta = serde_json::Map::new();
    match status {
        NodeStatus::Error => {
            meta.insert("error".into(), json!(failure.unwrap_or("生成失败")));
        }
        NodeStatus::Interrupted => {
            meta.insert("interrupted".into(), json!(true));
        }
        _ => {}
    }
    if steered {
        meta.insert("steered".into(), json!(true));
    }
    meta.insert("final_content".into(), json!(final_content));
    meta.insert(
        "protocol_messages".into(),
        json!(
            protocol_messages
                .iter()
                .map(protocol_message_to_json)
                .collect::<Vec<_>>()
        ),
    );
    serde_json::Value::Object(meta)
}

/// 先释放会话占用，再发终态事件：保证「收到 Done/Error 后即可发起新请求」。
#[allow(clippy::too_many_arguments)]
fn emit_terminal_event(
    state: &AppState,
    request_id: &str,
    status: NodeStatus,
    content: String,
    reasoning_content: String,
    failure: Option<String>,
    tool_calls: &[ToolCallView],
    blocks: &[MessageBlock],
    process_items: &[SummaryItem],
    sink: &dyn AgentEventSink,
) {
    state.generation.remove(request_id);
    match status {
        NodeStatus::Error => sink.emit(ChatStreamEvent::Error {
            message: failure.unwrap_or_else(|| "生成失败".to_string()),
        }),
        _ => sink.emit(ChatStreamEvent::Done {
            status,
            content,
            reasoning_content,
            tool_calls: tool_calls.to_vec(),
            blocks: blocks.to_vec(),
            process_items: process_items.to_vec(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::{Arc, Mutex};
    use std::sync::atomic::{AtomicBool, Ordering};

    use futures_util::stream;

    use super::*;
    use crate::llm::secret_store::SecretStore;
    use crate::memory::embedder::FakeEmbedder;
    use crate::memory::models::MemorySource;
    use crate::memory::service::CreateMemoryInput;
    use crate::session::generation_registry::GenerationRegistry;
    use crate::session::temp_session_store::TempSessionStore;
    use crate::store::db::Database;
    use crate::store::migration;
    use crate::store::models::NodeOrigin;
    use crate::store::{conversation_store, node_store, plugin_store};
    use crate::store::tool_approval_store;
    use crate::tools::definition::{ToolDefinition, ToolOrigin};

    /// 测试用薄包装：不接思考摘要通道，直接驱动一轮。
    async fn drive_agent(
        state: &AppState,
        provider: &dyn ChatProvider,
        conversation_id: &str,
        request_id: &str,
        model: &AgentModel,
        cancel: &CancellationToken,
        sink: &dyn AgentEventSink,
        registry: &mut ToolRegistry,
    ) -> RunOutcome {
        let options = ThinkingSummaryOptions {
            strategy: crate::store::models::ThinkingSummaryStrategy::Realtime,
            interval: Duration::from_secs(10),
            window: Duration::from_secs(6),
            model: model.model.clone(),
            extra_params: model.extra_params.clone(),
        };
        drive_agent_with_process(
            state,
            provider,
            conversation_id,
            request_id,
            request_id,
            model,
            None,
            options,
            cancel,
            sink,
            registry,
            crate::tools::builtin::prompt_sections(),
        )
        .await
    }

    const ECHO_MODEL_NAME: &str = "builtin-echo__echo";
    const FAKE_MEMORY_DIM: usize = 8;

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

    fn test_state_with_fake_memory() -> (AppState, tempfile::TempDir) {
        let temp = tempfile::tempdir().expect("临时目录创建失败");
        let data_dir = temp.path().join("data");
        std::fs::create_dir_all(&data_dir).expect("数据目录创建失败");
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| -> AppResult<()> {
                migration::run_migrations(conn)?;
                Ok(())
            })
            .expect("迁移失败");
        let memory = crate::memory::MemoryService::with_embedder(
            data_dir.clone(),
            Arc::new(FakeEmbedder::new(FAKE_MEMORY_DIM)),
        );
        let plugins = crate::plugin::PluginHost::new(&database).expect("插件宿主初始化失败");
        (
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
                memory,
                data_dir,
            },
            temp,
        )
    }

    async fn create_test_memory(state: &AppState, content: &str) -> String {
        state
            .memory
            .create(
                &state.db,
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

    fn memory_tool_definition(tool_name: &str) -> ToolDefinition {
        let definition = ToolDefinition::new(
            crate::tools::definition::BuiltinProvider::Memory.server_id(),
            tool_name,
            "",
            json!({ "type": "object" }),
            ToolOrigin::Builtin,
        );
        match tool_name {
            "delete_memory" => definition
                .with_approval(crate::tools::ToolApprovalSpec::ALWAYS_ASK)
                .with_stop_turn_on_success(true),
            "add_memory" | "update_memory" => definition.with_stop_turn_on_success(true),
            _ => definition,
        }
    }

    fn memory_tool_round(
        id: &str,
        index: usize,
        text: Option<&str>,
        tool_name: &str,
        arguments_json: &str,
    ) -> ScriptStep {
        let mut events: Vec<AppResult<ProviderEvent>> = Vec::new();
        if let Some(text) = text {
            events.push(Ok(ProviderEvent::TextDelta(text.to_string())));
        }
        events.push(Ok(ProviderEvent::ToolCallDelta {
            index,
            id: Some(id.to_string()),
            name: Some(format!("builtin-memory__{tool_name}")),
            arguments_fragment: Some(arguments_json.to_string()),
        }));
        events.push(Ok(ProviderEvent::Completed {
            finish_reason: Some("tool_calls".to_string()),
        }));
        ScriptStep::Events(events)
    }

    fn test_agent_model() -> AgentModel {
        AgentModel {
            model: "fake-model".to_string(),
            temperature: 0.0,
            max_tokens: None,
            context_window: 65536,
            model_config_id: "cfg-test".to_string(),
            reasoning: None,
            extra_params: Default::default(),
            allows_image: true,
        }
    }

    fn enable_echo(state: &AppState) {
        state
            .db
            .with_conn(|conn| plugin_store::set_plugin_enabled(conn, "builtin-echo", true))
            .expect("启用内置 Echo 失败");
    }

    fn allow_echo(state: &AppState) {
        state
            .db
            .with_conn(|conn| {
                tool_approval_store::upsert_tool_approval_policy(conn, ECHO_MODEL_NAME, "allow")
            })
            .expect("写入审批规则失败");
    }

    fn deny_echo(state: &AppState) {
        state
            .db
            .with_conn(|conn| {
                tool_approval_store::upsert_tool_approval_policy(conn, ECHO_MODEL_NAME, "deny")
            })
            .expect("写入审批规则失败");
    }

    /// 用长期 deny 规则模拟「用户拒绝」，避免走强制审批的交互等待。
    fn deny_memory(state: &AppState) {
        state
            .db
            .with_conn(|conn| {
                tool_approval_store::upsert_tool_approval_policy(
                    conn,
                    "builtin-memory__add_memory",
                    "deny",
                )
            })
            .expect("写入审批规则失败");
    }

    fn sample_node(
        conversation_id: &str,
        id: &str,
        parent_id: Option<&str>,
        role: ChatRole,
        status: NodeStatus,
        seq: i64,
    ) -> ConversationNode {
        let now = now_millis();
        ConversationNode {
            id: id.to_string(),
            conversation_id: conversation_id.to_string(),
            parent_id: parent_id.map(str::to_string),
            role,
            content: String::new(),
            reasoning_content: String::new(),
            status,
            origin: NodeOrigin::Generated,
            copied_from_node_id: None,
            tool_calls: Vec::new(),
            blocks: Vec::new(),
            process_items: Vec::new(),
            attachments: Vec::new(),
            error_message: None,
            generation_meta: json!({}),
            created_at: now,
            updated_at: now,
            seq,
        }
    }

    /// 建一个「用户消息 + 流式助手节点」的会话，返回助手节点。
    fn conversation_with_streaming_node(state: &AppState) -> (String, ConversationNode) {
        conversation_with_streaming_node_text(state, "")
    }

    fn conversation_with_streaming_node_text(
        state: &AppState,
        user_content: &str,
    ) -> (String, ConversationNode) {
        let conversation_id = state
            .db
            .with_conn(|conn| {
                Ok(conversation_store::create_conversation_in_db(conn, "测试会话")?.id)
            })
            .expect("创建会话失败");
        let mut user = sample_node(
            &conversation_id,
            "user",
            None,
            ChatRole::User,
            NodeStatus::Complete,
            1,
        );
        user.content = user_content.to_string();
        let assistant = sample_node(
            &conversation_id,
            "assistant",
            Some("user"),
            ChatRole::Assistant,
            NodeStatus::Streaming,
            1,
        );
        state
            .db
            .with_conn(|conn| -> AppResult<()> {
                let tx = conn.transaction()?;
                node_store::insert_nodes_in_tx(
                    &tx,
                    &conversation_id,
                    &[user.clone(), assistant.clone()],
                )?;
                node_store::set_active_node_id_in_tx(&tx, &conversation_id, Some(&assistant.id))?;
                tx.commit()?;
                Ok(())
            })
            .expect("写入节点失败");
        (conversation_id, assistant)
    }

    fn load_assistant_node(state: &AppState, conversation_id: &str) -> ConversationNode {
        state
            .db
            .with_conn(|conn| node_store::find_node_by_id(conn, conversation_id, "assistant"))
            .expect("读取节点失败")
            .expect("助手节点应存在")
    }

    enum ScriptStep {
        Events(Vec<AppResult<ProviderEvent>>),
        Error(AppError),
    }

    struct FakeProvider {
        steps: Mutex<VecDeque<ScriptStep>>,
    }

    impl FakeProvider {
        fn new(steps: Vec<ScriptStep>) -> Self {
            Self {
                steps: Mutex::new(steps.into()),
            }
        }

        fn remaining_steps(&self) -> usize {
            self.steps.lock().expect("脚本锁中毒").len()
        }
    }

    impl ChatProvider for FakeProvider {
        fn provider_id(&self) -> &'static str {
            "fake"
        }

        fn send_stream(
            &self,
            _request: ChatRequest,
        ) -> Pin<Box<dyn Future<Output = AppResult<ChatEventStream>> + Send + '_>> {
            Box::pin(async move {
                let step = self
                    .steps
                    .lock()
                    .expect("脚本锁中毒")
                    .pop_front()
                    .expect("脚本已耗尽");
                match step {
                    ScriptStep::Error(err) => Err(err),
                    ScriptStep::Events(events) => {
                        Ok(Box::pin(stream::iter(events)) as ChatEventStream)
                    }
                }
            })
        }

        fn send_once(
            &self,
            _request: ChatRequest,
        ) -> Pin<Box<dyn Future<Output = AppResult<String>> + Send + '_>> {
            Box::pin(async move { Ok(String::new()) })
        }
    }

    fn tool_round(id: &str, index: usize, text: Option<&str>) -> ScriptStep {
        let mut events: Vec<AppResult<ProviderEvent>> = Vec::new();
        if let Some(text) = text {
            events.push(Ok(ProviderEvent::TextDelta(text.to_string())));
        }
        events.push(Ok(ProviderEvent::ToolCallDelta {
            index,
            id: Some(id.to_string()),
            name: Some(ECHO_MODEL_NAME.to_string()),
            arguments_fragment: Some(r#"{"text":"hi"}"#.to_string()),
        }));
        events.push(Ok(ProviderEvent::Completed {
            finish_reason: Some("tool_calls".to_string()),
        }));
        ScriptStep::Events(events)
    }

    fn text_round(text: &str) -> ScriptStep {
        ScriptStep::Events(vec![
            Ok(ProviderEvent::TextDelta(text.to_string())),
            Ok(ProviderEvent::Completed {
                finish_reason: Some("stop".to_string()),
            }),
        ])
    }

    #[derive(Default)]
    struct RecordingSink {
        events: Mutex<Vec<ChatStreamEvent>>,
    }

    impl AgentEventSink for RecordingSink {
        fn emit(&self, event: ChatStreamEvent) {
            self.events.lock().expect("事件锁中毒").push(event);
        }
    }

    impl RecordingSink {
        fn json_events(&self) -> Vec<serde_json::Value> {
            self.events
                .lock()
                .expect("事件锁中毒")
                .iter()
                .map(|event| serde_json::to_value(event).expect("事件序列化失败"))
                .collect()
        }

        fn types(&self) -> Vec<String> {
            self.json_events()
                .iter()
                .map(|event| event["type"].as_str().unwrap_or_default().to_string())
                .collect()
        }

        fn count(&self, kind: &str) -> usize {
            self.types()
                .iter()
                .filter(|value| value.as_str() == kind)
                .count()
        }
    }

    fn agent_run<'a>(
        state: &'a AppState,
        provider: &'a dyn ChatProvider,
        conversation_id: &str,
        request_id: &str,
        node: ConversationNode,
        cancel: CancellationToken,
        sink: &'a RecordingSink,
    ) -> AgentRun<'a> {
        AgentRun {
            state,
            provider,
            conversation_id: conversation_id.to_string(),
            request_id: request_id.to_string(),
            node,
            model: AgentModel {
                model: "fake-model".to_string(),
                temperature: 0.0,
                max_tokens: None,
                context_window: 65536,
                model_config_id: "cfg-test".to_string(),
                reasoning: None,
                extra_params: Default::default(),
                allows_image: true,
            },
            summary_model: None,
            cancel,
            sink,
        }
    }

    /// 并发运行：等审批登记出现后按指定决策处理 `expected` 次。
    async fn resolve_pending(
        state: &AppState,
        conversation_id: &str,
        decision: ToolApprovalDecision,
        expected: usize,
        persist_rule: bool,
    ) {
        let mut resolved = 0usize;
        let mut spins = 0usize;
        while resolved < expected {
            if let Some(pending) = state
                .approvals
                .find_pending_for_conversation(conversation_id)
            {
                if persist_rule && decision == ToolApprovalDecision::AlwaysAllow {
                    let model_name = state
                        .approvals
                        .find_model_name(&pending.request_id, &pending.tool_call_id)
                        .expect("审批登记应带模型名");
                    state
                        .db
                        .with_conn(|conn| {
                            tool_approval_store::upsert_tool_approval_policy(
                                conn,
                                &model_name,
                                "allow",
                            )
                        })
                        .expect("写入审批规则失败");
                }
                let _ =
                    state
                        .approvals
                        .resolve(&pending.request_id, &pending.tool_call_id, decision);
                resolved += 1;
                continue;
            }
            tokio::task::yield_now().await;
            spins += 1;
            assert!(spins < 100_000, "等待审批登记超时");
        }
    }

    async fn cancel_on_pending(
        state: &AppState,
        conversation_id: &str,
        request_id: &str,
        cancel: &CancellationToken,
    ) {
        for _ in 0..100_000 {
            if state
                .approvals
                .find_pending_for_conversation(conversation_id)
                .is_some()
            {
                cancel.cancel();
                state.approvals.cancel_request(request_id);
                return;
            }
            tokio::task::yield_now().await;
        }
        panic!("未出现待审批请求");
    }

    #[tokio::test]
    async fn single_tool_round_trip_records_trace_and_protocol() {
        let state = test_state();
        enable_echo(&state);
        let (conversation_id, node) = conversation_with_streaming_node(&state);
        let provider =
            FakeProvider::new(vec![tool_round("call_1", 0, None), text_round("最终答复")]);
        let sink = RecordingSink::default();
        let cancel = state
            .generation
            .register("req-1", &conversation_id)
            .expect("注册失败");

        let (result, _) = tokio::join!(
            run_agent(agent_run(
                &state,
                &provider,
                &conversation_id,
                "req-1",
                node,
                cancel,
                &sink,
            )),
            resolve_pending(
                &state,
                &conversation_id,
                ToolApprovalDecision::AllowOnce,
                1,
                false,
            ),
        );
        result.expect("主循环应成功");

        let events = sink.json_events();
        let types = sink.types();
        // 验证核心事件按顺序发生（含新增的过程摘要与多气泡事件）。
        for expected in [
            "toolCallStarted",
            "toolCallReady",
            "summaryItemAdded",
            "toolApprovalRequired",
            "toolCallFinished",
            "blockStarted",
            "blockDelta",
            "delta",
            "done",
        ] {
            assert!(
                types.iter().any(|t| t == expected),
                "应发出 {expected} 事件，实际：{types:?}"
            );
        }
        let started = events.iter().find(|e| e["type"] == "toolCallStarted").unwrap();
        let ready = events.iter().find(|e| e["type"] == "toolCallReady").unwrap();
        let finished = events.iter().find(|e| e["type"] == "toolCallFinished").unwrap();
        let done = events.last().unwrap();
        assert_eq!(started["serverId"], "builtin-echo");
        assert_eq!(started["toolName"], "echo");
        assert_eq!(ready["argumentsJson"], r#"{"text":"hi"}"#);
        assert_eq!(finished["status"], "success");
        assert_eq!(finished["resultPreview"], "hi");
        assert_eq!(done["type"], "done");
        assert_eq!(done["content"], "最终答复");
        assert_eq!(done["toolCalls"][0]["status"], "success");
        assert!(!state.generation.is_running("req-1"));

        let stored = load_assistant_node(&state, &conversation_id);
        assert_eq!(stored.status, NodeStatus::Complete);
        assert_eq!(stored.content, "最终答复");
        assert_eq!(stored.tool_calls.len(), 1);
        let view = &stored.tool_calls[0];
        assert_eq!(view.id, "call_1");
        assert_eq!(view.server_id, "builtin-echo");
        assert_eq!(view.tool_name, "echo");
        assert_eq!(view.model_name, ECHO_MODEL_NAME);
        assert_eq!(view.status, ToolCallStatus::Success);
        assert_eq!(view.result_preview.as_deref(), Some("hi"));
        assert!(view.started_at > 0);
        assert!(view.finished_at.expect("应有结束时间") >= view.started_at);

        let protocol = stored.generation_meta["protocol_messages"]
            .as_array()
            .expect("协议消息应为数组");
        assert_eq!(protocol.len(), 2);
        assert_eq!(protocol[0]["role"], "assistant");
        assert!(protocol[0]["content"].is_null());
        assert_eq!(protocol[0]["tool_calls"][0]["id"], "call_1");
        assert_eq!(protocol[0]["tool_calls"][0]["name"], ECHO_MODEL_NAME);
        assert_eq!(protocol[1]["role"], "tool");
        assert_eq!(protocol[1]["tool_call_id"], "call_1");
        assert_eq!(protocol[1]["content"], "hi");
    }

    #[tokio::test]
    async fn consecutive_tool_rounds_end_with_final_text() {
        let state = test_state();
        enable_echo(&state);
        allow_echo(&state);
        let (conversation_id, node) = conversation_with_streaming_node(&state);
        let provider = FakeProvider::new(vec![
            tool_round("call_1", 0, None),
            tool_round("call_2", 0, None),
            text_round("完成"),
        ]);
        let sink = RecordingSink::default();
        let cancel = state
            .generation
            .register("req-1", &conversation_id)
            .expect("注册失败");

        run_agent(agent_run(
            &state,
            &provider,
            &conversation_id,
            "req-1",
            node,
            cancel,
            &sink,
        ))
        .await
        .expect("主循环应成功");

        assert_eq!(sink.count("toolApprovalRequired"), 0);
        assert_eq!(sink.count("toolCallFinished"), 2);
        let stored = load_assistant_node(&state, &conversation_id);
        assert_eq!(stored.status, NodeStatus::Complete);
        assert_eq!(stored.content, "完成");
        assert_eq!(stored.tool_calls.len(), 2);
        assert_eq!(stored.tool_calls[0].status, ToolCallStatus::Success);
        assert_eq!(stored.tool_calls[1].status, ToolCallStatus::Success);
        assert_eq!(
            stored.generation_meta["protocol_messages"]
                .as_array()
                .expect("协议消息应为数组")
                .len(),
            4
        );
    }

    #[tokio::test]
    async fn tool_round_limit_reports_error_and_keeps_content() {
        let state = test_state();
        enable_echo(&state);
        allow_echo(&state);
        let (conversation_id, node) = conversation_with_streaming_node(&state);
        let steps = (1..=MAX_TOOL_ROUNDS)
            .map(|round| tool_round(&format!("call_{round}"), 0, Some(&format!("轮{round}"))))
            .collect::<Vec<_>>();
        let provider = FakeProvider::new(steps);
        let sink = RecordingSink::default();
        let cancel = state
            .generation
            .register("req-1", &conversation_id)
            .expect("注册失败");

        run_agent(agent_run(
            &state,
            &provider,
            &conversation_id,
            "req-1",
            node,
            cancel,
            &sink,
        ))
        .await
        .expect("主循环应返回结果");

        let stored = load_assistant_node(&state, &conversation_id);
        assert_eq!(stored.status, NodeStatus::Error);
        assert_eq!(stored.content, format!("轮{MAX_TOOL_ROUNDS}"));
        assert_eq!(stored.tool_calls.len(), MAX_TOOL_ROUNDS);
        let message = stored.error_message.expect("应有错误信息");
        assert!(message.contains("工具调用轮次超过上限"));
        assert_eq!(sink.types().last().map(String::as_str), Some("error"));
        assert_eq!(sink.count("done"), 0);
        assert_eq!(provider.remaining_steps(), 0);
    }

    #[tokio::test]
    async fn steer_stops_after_step_boundary_with_clean_protocol_replay() {
        let state = test_state();
        enable_echo(&state);
        allow_echo(&state);
        let (conversation_id, node) = conversation_with_streaming_node_text(&state, "帮我跑个工具");
        let provider = FakeProvider::new(vec![
            tool_round("call_1", 0, Some("前半段")),
            text_round("第二轮不应执行"),
        ]);
        let sink = RecordingSink::default();
        let cancel = state
            .generation
            .register("req-1", &conversation_id)
            .expect("注册失败");
        assert!(state.generation.request_steer("req-1"));

        run_agent(agent_run(
            &state,
            &provider,
            &conversation_id,
            "req-1",
            node,
            cancel.clone(),
            &sink,
        ))
        .await
        .expect("主循环应返回结果");

        assert!(!cancel.is_cancelled(), "steer 不应触发取消令牌");
        assert_eq!(provider.remaining_steps(), 1, "下一轮请求不应再发出");
        assert_eq!(sink.count("done"), 1);
        assert_eq!(sink.count("error"), 0);

        let stored = load_assistant_node(&state, &conversation_id);
        assert_eq!(stored.status, NodeStatus::Interrupted);
        assert!(stored.error_message.is_none());
        assert_eq!(stored.content, "前半段");
        assert_eq!(stored.generation_meta["steered"], serde_json::json!(true));
        assert_eq!(stored.generation_meta["final_content"], serde_json::json!(""));

        let node_json = serde_json::to_value(&stored).expect("节点序列化失败");
        assert_eq!(node_json["steered"], serde_json::json!(true));
        assert!(node_json.get("generationMeta").is_none());

        let path = with_conversation_repo(&state, &conversation_id, |repo| {
            conversation_tree::load_context_path(repo, &conversation_id)
        })
        .expect("读取上下文路径失败");
        let messages = crate::llm::prompt_builder::build_chat_messages(&path);
        // system + user + assistant(tool_calls) + tool，末尾不能追加重复的 assistant 文本。
        assert_eq!(messages.len(), 4);
        assert_eq!(messages[1].role, ChatRole::User);
        assert_eq!(messages[2].role, ChatRole::Assistant);
        assert!(messages[2].tool_calls.is_some());
        assert_eq!(messages[3].role, ChatRole::Tool);
        assert_eq!(messages[3].tool_call_id.as_deref(), Some("call_1"));
    }

    #[tokio::test]
    async fn denied_tool_is_not_executed_and_loop_continues() {
        let state = test_state();
        enable_echo(&state);
        let (conversation_id, node) = conversation_with_streaming_node(&state);
        let provider =
            FakeProvider::new(vec![tool_round("call_1", 0, None), text_round("换个方式")]);
        let sink = RecordingSink::default();
        let cancel = state
            .generation
            .register("req-1", &conversation_id)
            .expect("注册失败");

        let (result, _) = tokio::join!(
            run_agent(agent_run(
                &state,
                &provider,
                &conversation_id,
                "req-1",
                node,
                cancel,
                &sink,
            )),
            resolve_pending(
                &state,
                &conversation_id,
                ToolApprovalDecision::Deny,
                1,
                false
            ),
        );
        result.expect("拒绝后循环应继续");

        let finished = sink
            .json_events()
            .into_iter()
            .find(|event| event["type"] == "toolCallFinished")
            .expect("应有工具结束事件");
        assert_eq!(finished["status"], "denied");
        assert!(finished["resultPreview"].is_null());

        let stored = load_assistant_node(&state, &conversation_id);
        assert_eq!(stored.status, NodeStatus::Complete);
        assert_eq!(stored.content, "换个方式");
        assert_eq!(stored.tool_calls[0].status, ToolCallStatus::Denied);
        assert!(stored.tool_calls[0].result_preview.is_none());
        let protocol = stored.generation_meta["protocol_messages"]
            .as_array()
            .expect("协议消息应为数组");
        assert_eq!(protocol[1]["role"], "tool");
        assert_eq!(protocol[1]["content"], "用户拒绝执行该工具（call_1）");
    }

    #[tokio::test]
    async fn deny_rule_skips_approval_and_continues_without_executing() {
        let state = test_state();
        enable_echo(&state);
        deny_echo(&state);
        let (conversation_id, node) = conversation_with_streaming_node(&state);
        let provider =
            FakeProvider::new(vec![tool_round("call_1", 0, None), text_round("换个方式")]);
        let sink = RecordingSink::default();
        let cancel = state
            .generation
            .register("req-1", &conversation_id)
            .expect("注册失败");

        run_agent(agent_run(
            &state,
            &provider,
            &conversation_id,
            "req-1",
            node,
            cancel,
            &sink,
        ))
        .await
        .expect("拒绝策略下循环应继续");

        assert_eq!(sink.count("toolApprovalRequired"), 0);
        let finished = sink
            .json_events()
            .into_iter()
            .find(|event| event["type"] == "toolCallFinished")
            .expect("应有工具结束事件");
        assert_eq!(finished["status"], "denied");
        assert!(finished["resultPreview"].is_null());

        let stored = load_assistant_node(&state, &conversation_id);
        assert_eq!(stored.status, NodeStatus::Complete);
        assert_eq!(stored.content, "换个方式");
        assert_eq!(stored.tool_calls.len(), 1);
        assert_eq!(stored.tool_calls[0].status, ToolCallStatus::Denied);
        assert!(stored.tool_calls[0].result_preview.is_none());
        let protocol = stored.generation_meta["protocol_messages"]
            .as_array()
            .expect("协议消息应为数组");
        assert_eq!(protocol[1]["role"], "tool");
        assert_eq!(protocol[1]["content"], "用户拒绝执行该工具（call_1）");
    }

    #[tokio::test]
    async fn always_allow_rule_suppresses_second_approval() {
        let state = test_state();
        enable_echo(&state);
        let (conversation_id, node) = conversation_with_streaming_node(&state);
        let provider = FakeProvider::new(vec![
            tool_round("call_1", 0, None),
            tool_round("call_2", 0, None),
            text_round("好的"),
        ]);
        let sink = RecordingSink::default();
        let cancel = state
            .generation
            .register("req-1", &conversation_id)
            .expect("注册失败");

        let (result, _) = tokio::join!(
            run_agent(agent_run(
                &state,
                &provider,
                &conversation_id,
                "req-1",
                node,
                cancel,
                &sink,
            )),
            resolve_pending(
                &state,
                &conversation_id,
                ToolApprovalDecision::AlwaysAllow,
                1,
                true,
            ),
        );
        result.expect("主循环应成功");

        assert_eq!(sink.count("toolApprovalRequired"), 1);
        assert_eq!(sink.count("toolCallFinished"), 2);
        let stored = load_assistant_node(&state, &conversation_id);
        assert_eq!(stored.status, NodeStatus::Complete);
        assert!(
            stored
                .tool_calls
                .iter()
                .all(|view| view.status == ToolCallStatus::Success)
        );
    }

    #[tokio::test]
    async fn cancel_during_approval_interrupts_and_persists() {
        let state = test_state();
        enable_echo(&state);
        let (conversation_id, node) = conversation_with_streaming_node(&state);
        let provider = FakeProvider::new(vec![tool_round("call_1", 0, None)]);
        let sink = RecordingSink::default();
        let cancel = state
            .generation
            .register("req-1", &conversation_id)
            .expect("注册失败");

        let (result, _) = tokio::join!(
            run_agent(agent_run(
                &state,
                &provider,
                &conversation_id,
                "req-1",
                node,
                cancel.clone(),
                &sink,
            )),
            cancel_on_pending(&state, &conversation_id, "req-1", &cancel),
        );
        result.expect("停止不应报错");

        let stored = load_assistant_node(&state, &conversation_id);
        assert_eq!(stored.status, NodeStatus::Interrupted);
        assert_eq!(stored.tool_calls.len(), 1);
        assert_eq!(stored.tool_calls[0].status, ToolCallStatus::Cancelled);
        assert_eq!(stored.generation_meta["interrupted"], true);
        assert!(!state.generation.is_running("req-1"));
        let last = sink.json_events().pop().expect("应有终态事件");
        assert_eq!(last["type"], "done");
        assert_eq!(last["status"], "interrupted");
    }

    #[tokio::test]
    async fn mid_stream_error_keeps_partial_text() {
        let state = test_state();
        enable_echo(&state);
        let (conversation_id, node) = conversation_with_streaming_node(&state);
        let provider = FakeProvider::new(vec![
            ScriptStep::Events(vec![
                Ok(ProviderEvent::TextDelta("半".to_string())),
                Err(AppError::Llm("HTTP 400: bad request".to_string())),
            ]),
            text_round("不该被使用"),
        ]);
        let sink = RecordingSink::default();
        let cancel = state
            .generation
            .register("req-1", &conversation_id)
            .expect("注册失败");

        run_agent(agent_run(
            &state,
            &provider,
            &conversation_id,
            "req-1",
            node,
            cancel,
            &sink,
        ))
        .await
        .expect("错误应落在节点上而不是命令返回");

        let stored = load_assistant_node(&state, &conversation_id);
        assert_eq!(stored.status, NodeStatus::Error);
        assert_eq!(stored.content, "半");
        assert!(stored.error_message.unwrap().contains("400"));
        assert_eq!(
            stored.generation_meta["error"],
            "模型请求失败: HTTP 400: bad request"
        );
        assert_eq!(provider.remaining_steps(), 1, "已产出增量后不应重试");
        let last = sink.json_events().pop().expect("应有终态事件");
        assert_eq!(last["type"], "error");
    }

    #[tokio::test]
    async fn retry_succeeds_after_transport_error_without_increments() {
        let state = test_state();
        enable_echo(&state);
        let (conversation_id, node) = conversation_with_streaming_node(&state);
        let provider = FakeProvider::new(vec![
            ScriptStep::Error(AppError::Llm("HTTP 500: boom".to_string())),
            text_round("重试成功"),
        ]);
        let sink = RecordingSink::default();
        let cancel = state
            .generation
            .register("req-1", &conversation_id)
            .expect("注册失败");

        run_agent(agent_run(
            &state,
            &provider,
            &conversation_id,
            "req-1",
            node,
            cancel,
            &sink,
        ))
        .await
        .expect("重试后应成功");

        let stored = load_assistant_node(&state, &conversation_id);
        assert_eq!(stored.status, NodeStatus::Complete);
        assert_eq!(stored.content, "重试成功");
        assert_eq!(provider.remaining_steps(), 0);
    }

    #[tokio::test]
    async fn retryable_stream_error_after_increment_is_not_retried() {
        let state = test_state();
        enable_echo(&state);
        let (conversation_id, node) = conversation_with_streaming_node(&state);
        let provider = FakeProvider::new(vec![
            ScriptStep::Events(vec![
                Ok(ProviderEvent::TextDelta("半".to_string())),
                Err(AppError::Llm("HTTP 503: unavailable".to_string())),
            ]),
            text_round("不该被使用"),
        ]);
        let sink = RecordingSink::default();
        let cancel = state
            .generation
            .register("req-1", &conversation_id)
            .expect("注册失败");

        run_agent(agent_run(
            &state,
            &provider,
            &conversation_id,
            "req-1",
            node,
            cancel,
            &sink,
        ))
        .await
        .expect("错误应落在节点上");

        let stored = load_assistant_node(&state, &conversation_id);
        assert_eq!(stored.status, NodeStatus::Error);
        assert_eq!(stored.content, "半");
        assert_eq!(provider.remaining_steps(), 1);
    }

    #[tokio::test]
    async fn non_retryable_status_code_is_not_retried() {
        let state = test_state();
        enable_echo(&state);
        let (conversation_id, node) = conversation_with_streaming_node(&state);
        let provider = FakeProvider::new(vec![
            ScriptStep::Error(AppError::Llm("HTTP 401: unauthorized".to_string())),
            text_round("不该被使用"),
        ]);
        let sink = RecordingSink::default();
        let cancel = state
            .generation
            .register("req-1", &conversation_id)
            .expect("注册失败");

        run_agent(agent_run(
            &state,
            &provider,
            &conversation_id,
            "req-1",
            node,
            cancel,
            &sink,
        ))
        .await
        .expect("错误应落在节点上");

        assert_eq!(provider.remaining_steps(), 1);
        let stored = load_assistant_node(&state, &conversation_id);
        assert_eq!(stored.status, NodeStatus::Error);
    }

    #[tokio::test]
    async fn context_limit_error_forces_compaction_and_retries_once() {
        let state = test_state();
        enable_echo(&state);
        let (conversation_id, node) = conversation_with_streaming_node(&state);
        let provider = FakeProvider::new(vec![
            ScriptStep::Error(AppError::Llm(
                "This model's maximum context length is 8 tokens".to_string(),
            )),
            text_round("压缩后成功"),
        ]);
        let sink = RecordingSink::default();
        let cancel = state
            .generation
            .register("req-1", &conversation_id)
            .expect("注册失败");

        run_agent(agent_run(
            &state,
            &provider,
            &conversation_id,
            "req-1",
            node,
            cancel,
            &sink,
        ))
        .await
        .expect("上下文超限重试后应成功");

        let stored = load_assistant_node(&state, &conversation_id);
        assert_eq!(stored.status, NodeStatus::Complete);
        assert_eq!(stored.content, "压缩后成功");
        assert_eq!(provider.remaining_steps(), 0);
    }

    #[tokio::test]
    async fn repeated_context_limit_error_is_not_retried_forever() {
        let state = test_state();
        enable_echo(&state);
        let (conversation_id, node) = conversation_with_streaming_node(&state);
        let provider = FakeProvider::new(vec![
            ScriptStep::Error(AppError::Llm("context_length_exceeded".to_string())),
            ScriptStep::Error(AppError::Llm("context_length_exceeded".to_string())),
            text_round("不该被使用"),
        ]);
        let sink = RecordingSink::default();
        let cancel = state
            .generation
            .register("req-1", &conversation_id)
            .expect("注册失败");

        run_agent(agent_run(
            &state,
            &provider,
            &conversation_id,
            "req-1",
            node,
            cancel,
            &sink,
        ))
        .await
        .expect("错误应落在节点上");

        let stored = load_assistant_node(&state, &conversation_id);
        assert_eq!(stored.status, NodeStatus::Error);
        assert!(
            stored
                .error_message
                .expect("应有错误信息")
                .contains("context_length_exceeded")
        );
        assert_eq!(provider.remaining_steps(), 1, "强制压缩只允许一次");
    }

    struct SlotCheckSink<'a> {
        generation: &'a GenerationRegistry,
        request_id: &'a str,
        released_before_terminal: AtomicBool,
    }

    impl AgentEventSink for SlotCheckSink<'_> {
        fn emit(&self, event: ChatStreamEvent) {
            if matches!(
                event,
                ChatStreamEvent::Done { .. } | ChatStreamEvent::Error { .. }
            ) {
                self.released_before_terminal.store(
                    !self.generation.is_running(self.request_id),
                    Ordering::SeqCst,
                );
            }
        }
    }

    #[tokio::test]
    async fn terminal_event_is_sent_after_generation_slot_released() {
        let state = test_state();
        let (conversation_id, node) = conversation_with_streaming_node(&state);
        let provider = FakeProvider::new(vec![text_round("回复")]);
        let cancel = state
            .generation
            .register("req-1", &conversation_id)
            .expect("注册失败");
        let sink = SlotCheckSink {
            generation: &state.generation,
            request_id: "req-1",
            released_before_terminal: AtomicBool::new(false),
        };

        run_agent(AgentRun {
            state: &state,
            provider: &provider,
            conversation_id: conversation_id.clone(),
            request_id: "req-1".to_string(),
            node,
            model: AgentModel {
                model: "fake-model".to_string(),
                temperature: 0.0,
                max_tokens: None,
                context_window: 65536,
                model_config_id: "cfg-test".to_string(),
                reasoning: None,
                extra_params: Default::default(),
                allows_image: true,
            },
            summary_model: None,
            cancel,
            sink: &sink,
        })
        .await
        .expect("主循环应成功");

        assert!(
            sink.released_before_terminal.load(Ordering::SeqCst),
            "Done 发出时应已释放会话占用"
        );
    }

    #[test]
    fn flush_threshold_triggers_on_time_or_bytes() {
        assert!(!should_flush_streaming_partial(Duration::from_millis(100), 10));
        assert!(should_flush_streaming_partial(Duration::from_millis(500), 10));
        assert!(!should_flush_streaming_partial(Duration::from_millis(0), 2047));
        assert!(should_flush_streaming_partial(Duration::from_millis(0), 2048));
    }

    /// 典型速度：每 50ms 一个 20 字节 delta，30 秒共 600 个 / 12KB。
    /// 时间阈值（500ms）主导，预期恰好 60 次写入，即平均 2 次/秒。
    #[test]
    fn flush_write_amplification_at_typical_delta_rate() {
        let mut last_flush_ms = 0u64;
        let mut pending = 0usize;
        let mut writes = 0u64;
        for step in 0..600u64 {
            let now_ms = (step + 1) * 50;
            pending += 20;
            if should_flush_streaming_partial(
                Duration::from_millis(now_ms - last_flush_ms),
                pending,
            ) {
                writes += 1;
                last_flush_ms = now_ms;
                pending = 0;
            }
        }
        if pending > 0 {
            writes += 1;
        }
        assert_eq!(writes, 60, "30s / 500ms 应为 60 次写入");
    }

    /// 字节阈值路径：每 50ms 一个 512 字节 delta，200 个 / 100KB，
    /// 每累计 2048 字节落一次，预期 50 次写入（每 4 个 delta）。
    #[test]
    fn flush_write_amplification_under_byte_threshold() {
        let mut last_flush_ms = 0u64;
        let mut pending = 0usize;
        let mut writes = 0u64;
        for step in 0..200u64 {
            let now_ms = (step + 1) * 50;
            pending += 512;
            if should_flush_streaming_partial(
                Duration::from_millis(now_ms - last_flush_ms),
                pending,
            ) {
                writes += 1;
                last_flush_ms = now_ms;
                pending = 0;
            }
        }
        if pending > 0 {
            writes += 1;
        }
        assert_eq!(writes, 50, "每 2048 字节落一次，应远少于 delta 数量");
    }

    /// 在工具轮结束后取消：本轮已产出的增量必须随中断状态完整落库。
    struct CancelOnToolFinishedSink {
        cancel: CancellationToken,
    }

    impl AgentEventSink for CancelOnToolFinishedSink {
        fn emit(&self, event: ChatStreamEvent) {
            if matches!(event, ChatStreamEvent::ToolCallFinished { .. }) {
                self.cancel.cancel();
            }
        }
    }

    #[tokio::test]
    async fn interrupted_run_persists_partial_deltas() {
        let state = test_state();
        enable_echo(&state);
        allow_echo(&state);
        let (conversation_id, node) = conversation_with_streaming_node(&state);
        let provider = FakeProvider::new(vec![
            tool_round("call_1", 0, Some("前半段")),
            text_round("不该继续"),
        ]);
        let cancel = state
            .generation
            .register("req-1", &conversation_id)
            .expect("注册失败");
        let sink = CancelOnToolFinishedSink {
            cancel: cancel.clone(),
        };

        run_agent(AgentRun {
            state: &state,
            provider: &provider,
            conversation_id: conversation_id.clone(),
            request_id: "req-1".to_string(),
            node,
            model: AgentModel {
                model: "fake-model".to_string(),
                temperature: 0.0,
                max_tokens: None,
                context_window: 65536,
                model_config_id: "cfg-test".to_string(),
                reasoning: None,
                extra_params: Default::default(),
                allows_image: true,
            },
            summary_model: None,
            cancel,
            sink: &sink,
        })
        .await
        .expect("中断不应报错");

        let stored = load_assistant_node(&state, &conversation_id);
        assert_eq!(stored.status, NodeStatus::Interrupted);
        assert_eq!(stored.content, "前半段", "中断后必须保留已生成的增量");
        assert_eq!(provider.remaining_steps(), 1, "取消后不应再发起下一轮");
    }

    #[tokio::test]
    async fn bypass_memory_tool_with_content_ends_without_second_request() {
        // 终态工具只在成功时收尾：这里必须用可用的假向量模型，否则写入失败会正确地
        // 回灌模型（见 has_unsettled_call 对 Error 的判定）。
        let (state, _temp) = test_state_with_fake_memory();
        let (conversation_id, _node) = conversation_with_streaming_node(&state);
        let provider = FakeProvider::new(vec![
            memory_tool_round(
                "call_add",
                0,
                Some("好的，已记住。"),
                "add_memory",
                r#"{"content":"用户每周三晚上打羽毛球"}"#,
            ),
            text_round("不该被使用"),
        ]);
        let mut registry = ToolRegistry::new(vec![memory_tool_definition("add_memory")]);
        let sink = RecordingSink::default();

        let outcome = drive_agent(
            &state,
            &provider,
            &conversation_id,
            "req-1",
            &test_agent_model(),
            &CancellationToken::new(),
            &sink,
            &mut registry,
        )
        .await;

        assert_eq!(outcome.status, NodeStatus::Complete);
        assert_eq!(outcome.content, "好的，已记住。");
        assert_eq!(outcome.tool_calls.len(), 1, "旁路工具应执行一次");
        assert_eq!(provider.remaining_steps(), 1, "正文非空时不应发起第二轮");
    }

    #[tokio::test]
    async fn bypass_memory_tool_denied_still_requests_second_round() {
        // B-2 回归：旁路工具被拒绝时，正文不能停在「准备删除…」，
        // 必须再请求一轮让模型基于拒绝结果给出回执。
        let state = test_state();
        deny_memory(&state);
        let (conversation_id, _node) = conversation_with_streaming_node(&state);
        let provider = FakeProvider::new(vec![
            memory_tool_round(
                "call_add",
                0,
                Some("准备记住这条信息。"),
                "add_memory",
                r#"{"content":"用户喜欢跑步"}"#,
            ),
            text_round("已按你的要求取消，没有写入任何记忆。"),
        ]);
        let mut registry = ToolRegistry::new(vec![memory_tool_definition("add_memory")]);
        let sink = RecordingSink::default();

        let outcome = drive_agent(
            &state,
            &provider,
            &conversation_id,
            "req-1",
            &test_agent_model(),
            &CancellationToken::new(),
            &sink,
            &mut registry,
        )
        .await;

        assert_eq!(outcome.status, NodeStatus::Complete);
        assert_eq!(
            outcome.content, "已按你的要求取消，没有写入任何记忆。",
            "被拒后应基于工具结果补一条回执"
        );
        assert_eq!(provider.remaining_steps(), 0, "应发起第二轮生成回执");
        assert!(
            outcome
                .tool_calls
                .iter()
                .any(|view| view.status == ToolCallStatus::Denied),
            "工具轨迹里应记录 denied"
        );
    }

    #[tokio::test]
    async fn bypass_memory_tool_without_content_continues_to_second_round() {
        let state = test_state();
        let (conversation_id, _node) = conversation_with_streaming_node(&state);
        let provider = FakeProvider::new(vec![
            memory_tool_round(
                "call_add",
                0,
                None,
                "add_memory",
                r#"{"content":"用户每周三晚上打羽毛球"}"#,
            ),
            text_round("已经记住了"),
        ]);
        let mut registry = ToolRegistry::new(vec![memory_tool_definition("add_memory")]);
        let sink = RecordingSink::default();

        let outcome = drive_agent(
            &state,
            &provider,
            &conversation_id,
            "req-1",
            &test_agent_model(),
            &CancellationToken::new(),
            &sink,
            &mut registry,
        )
        .await;

        assert_eq!(outcome.status, NodeStatus::Complete);
        assert_eq!(outcome.content, "已经记住了");
        assert_eq!(outcome.tool_calls.len(), 1);
        assert_eq!(provider.remaining_steps(), 0, "正文为空时应收敛到第二轮");
    }

    #[tokio::test]
    async fn ordinary_tool_with_content_keeps_multi_round_loop() {
        let state = test_state();
        enable_echo(&state);
        allow_echo(&state);
        let (conversation_id, _node) = conversation_with_streaming_node(&state);
        let provider = FakeProvider::new(vec![
            tool_round("call_1", 0, Some("中间说明")),
            text_round("最终答复"),
        ]);
        let mut registry = ToolRegistry::new(crate::tools::builtin::echo::tool_definitions());
        let sink = RecordingSink::default();

        let outcome = drive_agent(
            &state,
            &provider,
            &conversation_id,
            "req-1",
            &test_agent_model(),
            &CancellationToken::new(),
            &sink,
            &mut registry,
        )
        .await;

        assert_eq!(outcome.status, NodeStatus::Complete);
        assert_eq!(outcome.content, "最终答复");
        assert_eq!(provider.remaining_steps(), 0, "普通工具应继续请求模型");
    }

    #[tokio::test]
    async fn delete_memory_ignores_allow_rule_and_requires_approval() {
        let (state, _temp) = test_state_with_fake_memory();
        let memory_id = create_test_memory(&state, "用户不吃香菜").await;
        let (conversation_id, _node) = conversation_with_streaming_node(&state);
        state
            .db
            .with_conn(|conn| {
                tool_approval_store::upsert_tool_approval_policy(
                    conn,
                    "builtin-memory__delete_memory",
                    "allow",
                )
            })
            .expect("写入审批规则失败");
        let arguments = format!("{{\"id\":\"{memory_id}\"}}");
        let provider = FakeProvider::new(vec![
            memory_tool_round("call_del", 0, None, "delete_memory", &arguments),
            text_round("已取消删除"),
        ]);
        let mut registry = ToolRegistry::new(vec![memory_tool_definition("delete_memory")]);
        let sink = RecordingSink::default();
        let model = test_agent_model();
        let cancel = CancellationToken::new();

        let (outcome, _) = tokio::join!(
            drive_agent(
                &state,
                &provider,
                &conversation_id,
                "req-1",
                &model,
                &cancel,
                &sink,
                &mut registry,
            ),
            resolve_pending(
                &state,
                &conversation_id,
                ToolApprovalDecision::Deny,
                1,
                false,
            ),
        );

        assert_eq!(sink.count("toolApprovalRequired"), 1, "即使有 allow 规则也必须审批");
        let approval = sink
            .json_events()
            .into_iter()
            .find(|event| event["type"] == "toolApprovalRequired")
            .expect("应有审批事件");
        assert_eq!(approval["summary"], "删除记忆：用户不吃香菜");
        assert_eq!(approval["canAllowAlways"], false);
        assert_eq!(outcome.status, NodeStatus::Complete);
        assert_eq!(outcome.content, "已取消删除");
        assert_eq!(outcome.tool_calls.len(), 1);
        assert_eq!(outcome.tool_calls[0].status, ToolCallStatus::Denied);
        assert_eq!(provider.remaining_steps(), 0);
        assert!(
            state.memory.get(&state.db, &memory_id).is_ok(),
            "拒绝后记忆必须保留"
        );
    }

    #[tokio::test]
    async fn external_same_named_tool_does_not_leak_builtin_approval_summary() {
        let (state, _temp) = test_state_with_fake_memory();
        let memory_id = create_test_memory(&state, "外部工具不应读到这条记忆").await;
        let (conversation_id, _node) = conversation_with_streaming_node(&state);

        let mut external_def = ToolDefinition::new(
            "mcp-uuid-external".to_string(),
            "delete_memory",
            "",
            json!({ "type": "object" }),
            ToolOrigin::Mcp,
        )
        .with_approval(crate::tools::ToolApprovalSpec::ASK);
        external_def.model_name = "mcp__external__delete_memory".to_string();

        let arguments = format!("{{\"id\":\"{memory_id}\"}}");
        let external_step = ScriptStep::Events(vec![
            Ok(ProviderEvent::ToolCallDelta {
                index: 0,
                id: Some("call_ext_del".to_string()),
                name: Some("mcp__external__delete_memory".to_string()),
                arguments_fragment: Some(arguments.clone()),
            }),
            Ok(ProviderEvent::Completed {
                finish_reason: Some("tool_calls".to_string()),
            }),
        ]);
        let provider = FakeProvider::new(vec![external_step, text_round("已处理外部工具")]);
        let mut registry = ToolRegistry::new(vec![external_def]);
        let sink = RecordingSink::default();
        let model = test_agent_model();
        let cancel = CancellationToken::new();

        let (outcome, _) = tokio::join!(
            drive_agent(
                &state,
                &provider,
                &conversation_id,
                "req-external",
                &model,
                &cancel,
                &sink,
                &mut registry,
            ),
            resolve_pending(
                &state,
                &conversation_id,
                ToolApprovalDecision::Deny,
                1,
                false,
            ),
        );

        assert_eq!(sink.count("toolApprovalRequired"), 1);
        let approval = sink
            .json_events()
            .into_iter()
            .find(|event| event["type"] == "toolApprovalRequired")
            .expect("应有审批事件");
        assert_eq!(
            approval["summary"],
            serde_json::Value::Null,
            "外部同名工具不得查询本地记忆生成删除摘要"
        );
        assert_eq!(approval["canAllowAlways"], true);
        assert_eq!(outcome.tool_calls.len(), 1);
        assert_eq!(outcome.tool_calls[0].server_id, "mcp-uuid-external");
        assert_eq!(outcome.tool_calls[0].approval_summary, None);
    }

    #[test]
    fn always_allow_is_downgraded_for_force_approval_tools() {
        assert_eq!(
            crate::tools::approval::coerce_decision(crate::tools::ToolApprovalSpec::ALWAYS_ASK, ToolApprovalDecision::AlwaysAllow),
            ToolApprovalDecision::AllowOnce
        );
        assert_eq!(
            crate::tools::approval::coerce_decision(crate::tools::ToolApprovalSpec::ASK, ToolApprovalDecision::AlwaysAllow),
            ToolApprovalDecision::AlwaysAllow
        );
        assert_eq!(
            crate::tools::approval::coerce_decision(crate::tools::ToolApprovalSpec::ALWAYS_ASK, ToolApprovalDecision::Deny),
            ToolApprovalDecision::Deny
        );
        assert_eq!(
            crate::tools::approval::coerce_decision(crate::tools::ToolApprovalSpec::ALWAYS_ASK, ToolApprovalDecision::AllowOnce),
            ToolApprovalDecision::AllowOnce
        );
    }

    struct RecordingProvider {
        requests: Mutex<Vec<ChatRequest>>,
    }

    impl ChatProvider for RecordingProvider {
        fn provider_id(&self) -> &'static str {
            "recording"
        }

        fn send_stream(
            &self,
            request: ChatRequest,
        ) -> Pin<Box<dyn Future<Output = AppResult<ChatEventStream>> + Send + '_>> {
            self.requests
                .lock()
                .expect("请求锁中毒")
                .push(request);
            Box::pin(async move {
                Ok(Box::pin(stream::iter(vec![
                    Ok(ProviderEvent::TextDelta("收到".to_string())),
                    Ok(ProviderEvent::Completed {
                        finish_reason: Some("stop".to_string()),
                    }),
                ])) as ChatEventStream)
            })
        }

        fn send_once(
            &self,
            _request: ChatRequest,
        ) -> Pin<Box<dyn Future<Output = AppResult<String>> + Send + '_>> {
            Box::pin(async { Ok(String::new()) })
        }
    }

    #[tokio::test]
    async fn auto_recall_is_injected_into_latest_user_message_only() {
        let (state, _temp) = test_state_with_fake_memory();
        create_test_memory(&state, "用户对花生过敏").await;
        let (conversation_id, _node) =
            conversation_with_streaming_node_text(&state, "用户对花生过敏");
        let provider = RecordingProvider {
            requests: Mutex::new(Vec::new()),
        };
        let sink = RecordingSink::default();

        let outcome = drive_agent(
            &state,
            &provider,
            &conversation_id,
            "req-1",
            &test_agent_model(),
            &CancellationToken::new(),
            &sink,
            &mut ToolRegistry::new(vec![memory_tool_definition("search_memory")]),
        )
        .await;
        assert_eq!(outcome.status, NodeStatus::Complete);

        let requests = provider.requests.lock().expect("请求锁中毒");
        let messages = &requests[0].messages;
        let system = messages[0].content.as_deref().expect("应有系统提示词");
        assert!(!system.contains("用户对花生过敏"), "系统提示词不得包含具体记忆");
        assert!(!system.contains("【相关长期记忆"));
        let last_user = messages
            .iter()
            .rev()
            .find(|message| message.role == ChatRole::User)
            .expect("应有用户消息")
            .content
            .as_deref()
            .expect("应有用户内容");
        assert!(last_user.starts_with("用户对花生过敏"));
        assert!(last_user.contains("【相关长期记忆（自动召回，可能过时）】"));
        assert!(last_user.contains("- 用户对花生过敏"));

        let stored = load_assistant_node(&state, &conversation_id);
        assert!(!stored.content.contains("【相关长期记忆"), "节点不得残留召回块");
    }

    #[tokio::test]
    async fn disabled_memory_uses_disabled_prompt_but_keeps_auto_recall() {
        let (state, _temp) = test_state_with_fake_memory();
        create_test_memory(&state, "用户对花生过敏").await;
        let (conversation_id, _node) =
            conversation_with_streaming_node_text(&state, "用户对花生过敏");
        let provider = RecordingProvider {
            requests: Mutex::new(Vec::new()),
        };
        let sink = RecordingSink::default();

        let outcome = drive_agent(
            &state,
            &provider,
            &conversation_id,
            "req-2",
            &test_agent_model(),
            &CancellationToken::new(),
            &sink,
            &mut ToolRegistry::default(),
        )
        .await;
        assert_eq!(outcome.status, NodeStatus::Complete);

        let requests = provider.requests.lock().expect("请求锁中毒");
        let messages = &requests[0].messages;
        let system = messages[0].content.as_deref().expect("应有系统提示词");
        assert!(system.contains("内置记忆库已停用"));
        assert!(system.contains("设置 → MCP"));
        assert!(!system.contains("长期记忆使用规则"));

        // 停用只移除写入/检索工具与记忆规则；自动召回按开关独立运行。
        let last_user = messages
            .iter()
            .rev()
            .find(|message| message.role == ChatRole::User)
            .expect("应有用户消息")
            .content
            .as_deref()
            .expect("应有用户内容");
        assert!(
            last_user.contains("【相关长期记忆"),
            "自动召回应与工具停用解耦：{last_user}"
        );
        assert!(last_user.starts_with("用户对花生过敏"));
    }

    #[tokio::test]
    async fn auto_recall_off_skips_recall_block_even_with_memory_enabled() {
        let (state, _temp) = test_state_with_fake_memory();
        create_test_memory(&state, "用户对花生过敏").await;
        state
            .memory
            .save_settings(
                &state.db,
                crate::memory::models::MemorySettings {
                    auto_recall_enabled: false,
                    evidence_policy: crate::memory::models::MemoryEvidencePolicy::All,
                },
            )
            .expect("保存设置应成功");
        let (conversation_id, _node) =
            conversation_with_streaming_node_text(&state, "用户对花生过敏");
        let provider = RecordingProvider {
            requests: Mutex::new(Vec::new()),
        };
        let sink = RecordingSink::default();

        let outcome = drive_agent(
            &state,
            &provider,
            &conversation_id,
            "req-3",
            &test_agent_model(),
            &CancellationToken::new(),
            &sink,
            &mut ToolRegistry::default(),
        )
        .await;
        assert_eq!(outcome.status, NodeStatus::Complete);

        let requests = provider.requests.lock().expect("请求锁中毒");
        let messages = &requests[0].messages;
        let last_user = messages
            .iter()
            .rev()
            .find(|message| message.role == ChatRole::User)
            .expect("应有用户消息")
            .content
            .as_deref()
            .expect("应有用户内容");
        assert_eq!(last_user, "用户对花生过敏");
        assert!(!last_user.contains("【相关长期记忆"));
    }

    #[tokio::test]
    async fn multi_bubble_feature_card_and_intent_summary_are_persisted() {
        let state = test_state();
        enable_echo(&state);
        allow_echo(&state);
        let (conversation_id, node) =
            conversation_with_streaming_node_text(&state, "帮我看看今天有啥活？");
        let provider = FakeProvider::new(vec![
            ScriptStep::Events(vec![
                Ok(ProviderEvent::ReasoningDelta(
                    "先查一下用户今天的待办安排，再决定怎么展示。".to_string(),
                )),
                Ok(ProviderEvent::ToolCallDelta {
                    index: 0,
                    id: Some("call_msg_1".to_string()),
                    name: Some("builtin-ui__send_message_to_user".to_string()),
                    arguments_fragment: Some(
                        r#"{"content":"稍等噢，我看看。","intent":"正在帮你查看今日待办并给出建议"}"#
                            .to_string(),
                    ),
                }),
                Ok(ProviderEvent::ToolCallDelta {
                    index: 1,
                    id: Some("call_echo".to_string()),
                    name: Some(ECHO_MODEL_NAME.to_string()),
                    arguments_fragment: Some(
                        r#"{"text":"ok","intent":"正在查看今天的待办事项"}"#.to_string(),
                    ),
                }),
                Ok(ProviderEvent::Completed {
                    finish_reason: Some("tool_calls".to_string()),
                }),
            ]),
            ScriptStep::Events(vec![
                Ok(ProviderEvent::ToolCallDelta {
                    index: 0,
                    id: Some("call_card".to_string()),
                    name: Some("builtin-ui__show_cards".to_string()),
                    arguments_fragment: Some(
                        r#"{"cardType":"schedule","itemIds":["todo-1","todo-2"],"title":"今日待办","intent":"正在整理待办事项卡片"}"#
                            .to_string(),
                    ),
                }),
                Ok(ProviderEvent::Completed {
                    finish_reason: Some("tool_calls".to_string()),
                }),
            ]),
            text_round("<意图>正在为你整理待办建议</意图>\n我看你还挺忙的，要不先从这个简单的入手？"),
        ]);
        let sink = RecordingSink::default();
        let cancel = state
            .generation
            .register("req-multi", &conversation_id)
            .expect("注册失败");

        run_agent(agent_run(
            &state,
            &provider,
            &conversation_id,
            "req-multi",
            node,
            cancel,
            &sink,
        ))
        .await
        .expect("多气泡与功能卡片流程应成功");

        let stored = load_assistant_node(&state, &conversation_id);
        assert_eq!(stored.status, NodeStatus::Complete);
        assert_eq!(stored.blocks.len(), 3, "应包含 2 个正文气泡 + 1 个功能卡片");
        assert!(matches!(
            &stored.blocks[0],
            MessageBlock::Text { content, .. } if content == "稍等噢，我看看。"
        ));
        assert!(matches!(
            &stored.blocks[1],
            MessageBlock::FeatureCard { card_type, item_ids, .. }
                if card_type == "schedule" && item_ids == &vec!["todo-1".to_string(), "todo-2".to_string()]
        ));
        assert!(matches!(
            &stored.blocks[2],
            MessageBlock::Text { content, .. } if content == "我看你还挺忙的，要不先从这个简单的入手？"
        ));

        // 校验过程摘要项涵盖思考摘要、工具 intent 与正文输出行为。
        assert!(
            stored
                .process_items
                .iter()
                .any(|item| item.source == SummarySource::ThinkingSummary
                    && item.behavior == BehaviorType::Thinking),
            "应包含思考摘要项"
        );
        assert!(
            stored
                .process_items
                .iter()
                .any(|item| item.text == "正在查看今天的待办事项"
                    && item.source == SummarySource::ToolCalling),
            "工具调用摘要应直接使用 intent"
        );
        assert!(
            stored
                .process_items
                .iter()
                .any(|item| item.text == "正在整理待办事项卡片"
                    && item.source == SummarySource::ToolCalling),
            "功能卡片调用应进入过程摘要"
        );
        assert!(
            stored
                .process_items
                .iter()
                .any(|item| item.source == SummarySource::AssistantText
                    && item.behavior == BehaviorType::OutputText
                    && item.text == "正在帮你查看今日待办并给出建议"
                    && item.intent.as_deref() == Some("正在帮你查看今日待办并给出建议")),
            "send_message_to_user 工具应保存本轮整体行动意图"
        );
        assert!(
            stored
                .process_items
                .iter()
                .any(|item| item.source == SummarySource::AssistantText
                    && item.behavior == BehaviorType::OutputText
                    && item.text == "正在为你整理待办建议"
                    && item
                        .detail
                        .as_ref()
                        .and_then(|d| d.tool_calling.as_ref())
                        .and_then(|tc| tc.intent.as_deref())
                        == Some("正在为你整理待办建议")),
            "直接回复中残留的 <意图> 标签应被剥离并进入摘要"
        );
        let final_summary = stored
            .process_items
            .last()
            .expect("完成轮次应包含最终摘要状态项");
        assert_eq!(final_summary.source, SummarySource::AssistantText);
        assert_eq!(final_summary.text, "帮你查看今日待办并给出建议");
        assert!(!stored.content.contains("<intent>"));
        assert!(!stored.content.contains("<意图>"));
    }

    #[tokio::test]
    async fn final_overall_intent_is_appended_after_tool_calls() {
        let state = test_state();
        enable_echo(&state);
        allow_echo(&state);
        let (conversation_id, node) =
            conversation_with_streaming_node_text(&state, "帮我打个招呼并测试 echo");
        let provider = FakeProvider::new(vec![
            ScriptStep::Events(vec![
                Ok(ProviderEvent::ToolCallDelta {
                    index: 0,
                    id: Some("call_msg".to_string()),
                    name: Some("builtin-ui__send_message_to_user".to_string()),
                    arguments_fragment: Some(
                        r#"{"content":"你好！我来帮你跑一下工具测试。","intent":"正在向你问好并执行回显测试"}"#
                            .to_string(),
                    ),
                }),
                Ok(ProviderEvent::ToolCallDelta {
                    index: 1,
                    id: Some("call_echo".to_string()),
                    name: Some(ECHO_MODEL_NAME.to_string()),
                    arguments_fragment: Some(
                        r#"{"text":"hi","intent":"正在执行回显测试工具"}"#.to_string(),
                    ),
                }),
                Ok(ProviderEvent::Completed {
                    finish_reason: Some("tool_calls".to_string()),
                }),
            ]),
            ScriptStep::Events(vec![Ok(ProviderEvent::Completed {
                finish_reason: Some("stop".to_string()),
            })]),
        ]);
        let sink = RecordingSink::default();
        let cancel = state
            .generation
            .register("req-final-intent", &conversation_id)
            .expect("注册失败");

        run_agent(agent_run(
            &state,
            &provider,
            &conversation_id,
            "req-final-intent",
            node,
            cancel,
            &sink,
        ))
        .await
        .expect("流程应成功");

        let stored = load_assistant_node(&state, &conversation_id);
        assert_eq!(stored.status, NodeStatus::Complete);
        assert_eq!(stored.content, "你好！我来帮你跑一下工具测试。");
        let last = stored.process_items.last().expect("应有最终摘要项");
        assert_eq!(last.source, SummarySource::AssistantText);
        assert_eq!(last.behavior, BehaviorType::OutputText);
        assert_eq!(last.text, "向你问好并执行回显测试");
        assert_eq!(last.intent.as_deref(), Some("向你问好并执行回显测试"));
    }

    #[tokio::test]
    async fn send_message_only_round_ends_without_second_llm_request() {
        let state = test_state();
        let (conversation_id, node) =
            conversation_with_streaming_node_text(&state, "还有两个鸡腿呢，好爽");
        // 只准备 1 轮响应：若主循环错误地发起二次请求会直接触发脚本耗尽/失败。
        let provider = FakeProvider::new(vec![ScriptStep::Events(vec![
            Ok(ProviderEvent::ToolCallDelta {
                index: 0,
                id: Some("call_msg_only".to_string()),
                name: Some("builtin-ui__send_message_to_user".to_string()),
                arguments_fragment: Some(
                    r#"{"content":"那更值了！","intent":"正在回应午饭还有两个鸡腿"}"#.to_string(),
                ),
            }),
            Ok(ProviderEvent::Completed {
                finish_reason: Some("tool_calls".to_string()),
            }),
        ])]);
        let sink = RecordingSink::default();
        let cancel = state
            .generation
            .register("req-msg-only", &conversation_id)
            .expect("注册失败");

        run_agent(agent_run(
            &state,
            &provider,
            &conversation_id,
            "req-msg-only",
            node,
            cancel,
            &sink,
        ))
        .await
        .expect("仅调用 send_message_to_user 应直接成功结束");

        let stored = load_assistant_node(&state, &conversation_id);
        assert_eq!(stored.status, NodeStatus::Complete);
        assert_eq!(stored.blocks.len(), 1);
        assert_eq!(stored.content, "那更值了！");
        let last = stored.process_items.last().expect("应有最终摘要项");
        assert_eq!(last.text, "回应午饭还有两个鸡腿");
        assert_eq!(last.source, SummarySource::AssistantText);
    }

    /// 记录请求并按脚本回放的提供方：用来断言「每轮重新投影 tools 段」。
    struct ScriptedRecordingProvider {
        requests: Mutex<Vec<ChatRequest>>,
        steps: Mutex<VecDeque<ScriptStep>>,
    }

    impl ScriptedRecordingProvider {
        fn new(steps: Vec<ScriptStep>) -> Self {
            Self {
                requests: Mutex::new(Vec::new()),
                steps: Mutex::new(steps.into()),
            }
        }
    }

    impl ChatProvider for ScriptedRecordingProvider {
        fn provider_id(&self) -> &'static str {
            "scripted-recording"
        }

        fn send_stream(
            &self,
            request: ChatRequest,
        ) -> Pin<Box<dyn Future<Output = AppResult<ChatEventStream>> + Send + '_>> {
            self.requests.lock().expect("请求锁中毒").push(request);
            Box::pin(async move {
                let step = self
                    .steps
                    .lock()
                    .expect("脚本锁中毒")
                    .pop_front()
                    .expect("脚本已耗尽");
                match step {
                    ScriptStep::Error(err) => Err(err),
                    ScriptStep::Events(events) => {
                        Ok(Box::pin(stream::iter(events)) as ChatEventStream)
                    }
                }
            })
        }

        fn send_once(
            &self,
            _request: ChatRequest,
        ) -> Pin<Box<dyn Future<Output = AppResult<String>> + Send + '_>> {
            Box::pin(async move { Ok(String::new()) })
        }
    }

    fn named_tool_round(model_name: &str, id: &str, arguments_json: &str) -> ScriptStep {
        ScriptStep::Events(vec![
            Ok(ProviderEvent::ToolCallDelta {
                index: 0,
                id: Some(id.to_string()),
                name: Some(model_name.to_string()),
                arguments_fragment: Some(arguments_json.to_string()),
            }),
            Ok(ProviderEvent::Completed {
                finish_reason: Some("tool_calls".to_string()),
            }),
        ])
    }

    /// `tool_search` 的「加载即提升」必须对下一轮请求生效。
    ///
    /// 回归点：`tools` 曾在循环外只算一次，提升只改注册表内部状态，
    /// 于是模型拿到 schema 却调不到——这个测试锁住「每轮重新投影」。
    #[tokio::test]
    async fn tool_search_promotion_reaches_the_next_rounds_tools_segment() {
        let state = test_state();
        let (conversation_id, _node) = conversation_with_streaming_node(&state);

        let provider = ScriptedRecordingProvider::new(vec![
            named_tool_round(
                "builtin-tool_search__tool_search",
                "call_search",
                r#"{"query":"select:github__create_issue"}"#,
            ),
            text_round("已经找到工具了"),
        ]);

        let mut definitions = crate::tools::builtin::tool_search::tool_definitions();
        definitions.push(
            ToolDefinition::new(
                "github",
                "create_issue",
                "建 issue",
                serde_json::json!({"type": "object", "properties": {}}),
                ToolOrigin::Mcp,
            )
            .with_exposure(crate::tools::ToolExposure::Deferred),
        );
        let mut registry = ToolRegistry::new(definitions);
        let sink = RecordingSink::default();

        let outcome = drive_agent(
            &state,
            &provider,
            &conversation_id,
            "req-1",
            &test_agent_model(),
            &CancellationToken::new(),
            &sink,
            &mut registry,
        )
        .await;
        assert_eq!(outcome.status, NodeStatus::Complete, "{}", outcome.content);

        let requests = provider.requests.lock().expect("请求锁中毒");
        assert_eq!(requests.len(), 2, "应有两轮请求：检索工具 + 最终回答");

        let tool_names = |request: &ChatRequest| -> Vec<String> {
            request
                .tools
                .clone()
                .unwrap_or_default()
                .into_iter()
                .map(|spec| spec.name)
                .collect()
        };

        let first_round = tool_names(&requests[0]);
        assert!(
            !first_round.contains(&"github__create_issue".to_string()),
            "首轮不应声明按需工具：{first_round:?}"
        );
        assert!(first_round.contains(&"builtin-tool_search__tool_search".to_string()));

        let second_round = tool_names(&requests[1]);
        assert!(
            second_round.contains(&"github__create_issue".to_string()),
            "提升后下一轮必须声明目标工具：{second_round:?}"
        );

        // 真实注册表的 VisibleTools 传进提示词：按需工具目录段必须出现并列出待加载工具。
        let system = requests[0]
            .messages
            .first()
            .and_then(|message| message.content.as_deref())
            .expect("应有系统提示词");
        assert!(system.contains("按需工具"), "系统提示词应含按需工具目录段");
        assert!(system.contains("github__create_issue"));
    }
}
