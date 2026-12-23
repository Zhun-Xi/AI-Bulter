//! 上下文装配与压缩。
//!
//! 两级策略移植自 Codex `core/src/compact.rs` 与 ZCode `runtime/methods/compact.ts`：
//! 1. 微压缩：只保留最近若干条工具结果，其余替换为占位符；
//! 2. 摘要压缩：按「user 消息开启一轮」分组，把较早轮次交给独立摘要请求；
//! 3. 降级：摘要失败或仍超限时硬裁剪最旧轮次，并注入省略标记。
//!
//! 压缩只作用于「本次请求要发的消息列表」，不修改会话树；摘要结果按
//! `(conversation_id, active_node_id, model_config_id)` 缓存在内存里。

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use crate::agent::agent_loop::AgentModel;
use crate::error::{AppError, AppResult};
use crate::llm::context_budget::{estimate_messages_tokens, estimate_text_tokens, BudgetThresholds};
use crate::llm::prompt_builder::{self, MediaCapability};
use crate::prompt::assembly::PromptContext;
use crate::llm::provider::{ChatMessage, ChatProvider, ChatRequest};
use crate::llm::stream_event::ContextCompactionKind;
use crate::store::models::{ChatRole, ConversationNode};

/// 旧工具结果的占位文本。
pub const MICRO_TOOL_PLACEHOLDER: &str = "[旧工具输出已清理]";
/// 摘要注入消息的前缀。
pub const SUMMARY_PREFIX: &str = "[上下文压缩摘要]";
/// 硬裁剪后注入的省略标记。
pub const OMITTED_NOTICE: &str = "[较早对话因超出上下文预算已省略]";
/// 单条消息被截断时的标注。
const TRUNCATED_MARKER: &str = "…（内容已截断）";

/// 微压缩保留的最近工具结果条数。
const KEEP_RECENT_TOOL_RESULTS: usize = 3;
/// 摘要压缩默认保留的最近轮次。
const KEEP_RECENT_ROUNDS: usize = 2;
/// 上下文超限强制压缩时保留的最近轮次。
const KEEP_RECENT_ROUNDS_FORCED: usize = 1;
/// 摘要输入中单条普通消息的字符上限。
const SUMMARY_INPUT_CHAR_LIMIT: usize = 2000;
/// 摘要输入中单条工具结果的字符上限。
const TOOL_RESULT_SUMMARY_CHAR_LIMIT: usize = 1000;
/// 摘要请求超时。
const SUMMARY_TIMEOUT: Duration = Duration::from_secs(60);
/// 单条消息可用预算的下限，避免被压缩到完全不可读。
const MIN_MESSAGE_BUDGET: usize = 64;

const SUMMARY_SYSTEM_PROMPT: &str = "你是一个对话上下文压缩器。把给定的历史轮次压缩成一段便于后续对话使用的中文摘要。\
只保留事实、已经做出的决定、未完成的任务与关键工具结果；\
不要编造任何未出现的信息，也不要输出客套话、标题或 Markdown 标题；\
直接输出摘要正文。";

/// 一次压缩事件，供 `agent_loop` 转成 `contextCompacted` 流事件。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompactionEvent {
    pub kind: ContextCompactionKind,
    pub saved_tokens: u64,
}

/// 装配结果：最终消息列表与本次发生的压缩事件。
#[derive(Debug, Clone)]
pub struct ContextAssembly {
    pub messages: Vec<ChatMessage>,
    pub events: Vec<CompactionEvent>,
}

/// 缓存键四元组：模型名也参与，避免同一配置下切换模型复用旧摘要。
type CacheKey = (String, String, String, String);

/// 摘要缓存。活跃节点变化即自然失效；进程重启后丢失，最多多花一次摘要调用。
#[derive(Debug, Default)]
pub struct CompactionCache {
    entries: Mutex<HashMap<CacheKey, String>>,
}

impl CompactionCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(
        &self,
        conversation_id: &str,
        active_node_id: &str,
        model_config_id: &str,
        model: &str,
    ) -> Option<String> {
        let key = cache_key(conversation_id, active_node_id, model_config_id, model);
        self.entries
            .lock()
            .expect("压缩缓存锁中毒")
            .get(&key)
            .cloned()
    }

    pub fn put(
        &self,
        conversation_id: &str,
        active_node_id: &str,
        model_config_id: &str,
        model: &str,
        summary: String,
    ) {
        let key = cache_key(conversation_id, active_node_id, model_config_id, model);
        self.entries
            .lock()
            .expect("压缩缓存锁中毒")
            .insert(key, summary);
    }

    /// 会话内任何节点变更（编辑、切分支、重新生成、追加消息）都应调用。
    pub fn invalidate_conversation(&self, conversation_id: &str) {
        self.entries
            .lock()
            .expect("压缩缓存锁中毒")
            .retain(|(stored_conversation, _, _, _), _| stored_conversation != conversation_id);
    }

    pub fn clear(&self) {
        self.entries.lock().expect("压缩缓存锁中毒").clear();
    }
}

fn cache_key(
    conversation_id: &str,
    active_node_id: &str,
    model_config_id: &str,
    model: &str,
) -> CacheKey {
    (
        conversation_id.to_string(),
        active_node_id.to_string(),
        model_config_id.to_string(),
        model.to_string(),
    )
}

/// 装配本次请求的上下文，必要时执行微压缩与摘要压缩。
///
/// 约束：不改 `path`、不写数据库；返回的第一条消息恒为原始系统提示词。
/// `media_capability` 决定文档内嵌图片是内联发送还是降级为文本说明。
#[allow(clippy::too_many_arguments)]
pub async fn assemble_context(
    provider: &dyn ChatProvider,
    model: &AgentModel,
    cache: &CompactionCache,
    conversation_id: &str,
    active_node_id: &str,
    path: &[ConversationNode],
    force_summary: bool,
    recall_block: Option<&str>,
    prompt_context: &PromptContext,
    media_capability: MediaCapability,
) -> AppResult<ContextAssembly> {
    let mut messages =
        prompt_builder::build_request_messages_with_capability(path, prompt_context, media_capability);
    // 召回块只进入本次请求的最新用户消息，节点与系统提示词保持不变。
    append_recall_to_latest_user(&mut messages, recall_block);
    let mut events = Vec::new();
    let thresholds = BudgetThresholds::from_model(model.context_window, model.max_tokens);
    let mut tokens = estimate_messages_tokens(&messages);

    if tokens <= thresholds.micro_threshold && !force_summary {
        return Ok(ContextAssembly { messages, events });
    }

    let micro_saved = micro_compact(&mut messages);
    if micro_saved > 0 {
        events.push(CompactionEvent {
            kind: ContextCompactionKind::Micro,
            saved_tokens: micro_saved as u64,
        });
        tokens = estimate_messages_tokens(&messages);
    }

    if tokens <= thresholds.auto_threshold && !force_summary {
        return Ok(ContextAssembly { messages, events });
    }

    let before_summary_tokens = estimate_messages_tokens(&messages);
    let keep_rounds = if force_summary {
        KEEP_RECENT_ROUNDS_FORCED
    } else {
        KEEP_RECENT_ROUNDS
    };
    let summary_applied = apply_summary(
        provider,
        model,
        cache,
        conversation_id,
        active_node_id,
        &mut messages,
        keep_rounds,
    )
    .await;

    if summary_applied {
        let saved = before_summary_tokens.saturating_sub(estimate_messages_tokens(&messages));
        events.push(CompactionEvent {
            kind: ContextCompactionKind::Summary,
            saved_tokens: saved as u64,
        });
    }

    if estimate_messages_tokens(&messages) > thresholds.auto_threshold {
        // 摘要失败或仍超限：硬裁剪最旧轮次，并尽量截断剩余单条超长消息。
        let saved = hard_trim(&mut messages, thresholds.usable_tokens);
        if !summary_applied && saved > 0 {
            events.push(CompactionEvent {
                kind: ContextCompactionKind::Summary,
                saved_tokens: saved as u64,
            });
        }
        truncate_oversized_messages(&mut messages, thresholds.usable_tokens);
    }

    Ok(ContextAssembly { messages, events })
}

/// 把召回块追加到最后一条 `user` 消息末尾；返回是否实际注入。
///
/// 只操作传入的消息副本，不写回节点；空块或无用户消息时不做改动。
pub fn append_recall_to_latest_user(messages: &mut [ChatMessage], block: Option<&str>) -> bool {
    let Some(block) = block.map(str::trim).filter(|value| !value.is_empty()) else {
        return false;
    };
    let Some(message) = messages
        .iter_mut()
        .rev()
        .find(|message| message.role == ChatRole::User)
    else {
        return false;
    };
    match message.content.as_mut() {
        Some(content) => {
            content.push_str("\n\n");
            content.push_str(block);
        }
        None => message.content = Some(block.to_string()),
    }
    true
}

/// 只保留最近 [`KEEP_RECENT_TOOL_RESULTS`] 条工具结果，其余替换为占位符；返回节省的 token。
fn micro_compact(messages: &mut [ChatMessage]) -> usize {
    let tool_indices = messages
        .iter()
        .enumerate()
        .filter(|(_, message)| message.role == ChatRole::Tool)
        .map(|(index, _)| index)
        .collect::<Vec<_>>();
    if tool_indices.len() <= KEEP_RECENT_TOOL_RESULTS {
        return 0;
    }
    let clear_count = tool_indices.len() - KEEP_RECENT_TOOL_RESULTS;
    let mut saved = 0usize;
    for index in tool_indices.into_iter().take(clear_count) {
        let Some(content) = messages[index].content.as_mut() else {
            continue;
        };
        if content == MICRO_TOOL_PLACEHOLDER {
            continue;
        }
        saved += estimate_text_tokens(content)
            .saturating_sub(estimate_text_tokens(MICRO_TOOL_PLACEHOLDER));
        *content = MICRO_TOOL_PLACEHOLDER.to_string();
    }
    saved
}

/// 把较早轮次摘要后注入系统消息；成功返回 `true`，失败或被跳过返回 `false`。
#[allow(clippy::too_many_arguments)]
async fn apply_summary(
    provider: &dyn ChatProvider,
    model: &AgentModel,
    cache: &CompactionCache,
    conversation_id: &str,
    active_node_id: &str,
    messages: &mut Vec<ChatMessage>,
    keep_rounds: usize,
) -> bool {
    let prefix_len = leading_system_count(messages);
    let prefix = messages[..prefix_len].to_vec();
    let groups = split_rounds(&messages[prefix_len..]);
    if groups.len() <= keep_rounds {
        return false;
    }
    let summarize_count = groups.len() - keep_rounds;
    let (old_groups, keep_groups) = groups.split_at(summarize_count);

    let summary = match cache.get(
        conversation_id,
        active_node_id,
        &model.model_config_id,
        &model.model,
    ) {
        Some(cached) => Some(cached),
        None => match request_summary(provider, model, old_groups).await {
            Ok(summary) => {
                let summary = summary.trim().to_string();
                if summary.is_empty() {
                    None
                } else {
                    cache.put(
                        conversation_id,
                        active_node_id,
                        &model.model_config_id,
                        &model.model,
                        summary.clone(),
                    );
                    Some(summary)
                }
            }
            Err(err) => {
                tracing::warn!(
                    conversation_id = %conversation_id,
                    error = %err,
                    "上下文摘要请求失败，将降级为硬裁剪"
                );
                None
            }
        },
    };

    let Some(summary) = summary else {
        return false;
    };

    let mut rebuilt = prefix;
    rebuilt.push(system_message(format!("{SUMMARY_PREFIX}\n{summary}")));
    for group in keep_groups {
        rebuilt.extend(group.iter().cloned());
    }
    *messages = rebuilt;
    true
}

async fn request_summary(
    provider: &dyn ChatProvider,
    model: &AgentModel,
    old_groups: &[Vec<ChatMessage>],
) -> AppResult<String> {
    let request = ChatRequest {
        model: model.model.clone(),
        messages: vec![
            system_message(SUMMARY_SYSTEM_PROMPT.to_string()),
            ChatMessage {
                role: ChatRole::User,
                content: Some(build_summary_input(old_groups)),
                media: Vec::new(),
                tool_calls: None,
                tool_call_id: None,
            },
        ],
        temperature: 0.2,
        max_tokens: Some(1024),
        stream: false,
        tools: None,
        tool_choice: Some("none".to_string()),
        reasoning: model.reasoning.clone(),
        extra_params: model.extra_params.clone(),
    };
    match tokio::time::timeout(SUMMARY_TIMEOUT, provider.send_once(request)).await {
        Ok(result) => result,
        Err(_) => Err(AppError::Llm("上下文摘要请求超时".into())),
    }
}

fn build_summary_input(old_groups: &[Vec<ChatMessage>]) -> String {
    let mut input = String::new();
    for group in old_groups {
        for message in group {
            input.push('[');
            input.push_str(message.role.as_str());
            input.push_str("] ");
            input.push_str(&render_summary_content(message));
            input.push('\n');
        }
    }
    input
}

fn render_summary_content(message: &ChatMessage) -> String {
    let limit = if message.role == ChatRole::Tool {
        TOOL_RESULT_SUMMARY_CHAR_LIMIT
    } else {
        SUMMARY_INPUT_CHAR_LIMIT
    };
    if let Some(content) = message.content.as_deref() {
        return truncate_chars(content, limit);
    }
    if let Some(tool_calls) = message.tool_calls.as_ref() {
        let rendered = tool_calls
            .iter()
            .map(|call| format!("{} {}", call.name, call.arguments))
            .collect::<Vec<_>>()
            .join("; ");
        return truncate_chars(&rendered, limit);
    }
    "(空)".to_string()
}

/// 以 user 消息为轮次起点分组；首条不是 user 时也单独成组。
fn split_rounds(messages: &[ChatMessage]) -> Vec<Vec<ChatMessage>> {
    let mut groups: Vec<Vec<ChatMessage>> = Vec::new();
    for message in messages {
        if message.role == ChatRole::User || groups.is_empty() {
            groups.push(Vec::new());
        }
        groups
            .last_mut()
            .expect("分组刚创建，必然存在")
            .push(message.clone());
    }
    groups
}

/// 前导系统消息（原始系统提示词与已注入的摘要/省略标记）保持原位。
fn leading_system_count(messages: &[ChatMessage]) -> usize {
    messages
        .iter()
        .take_while(|message| message.role == ChatRole::System)
        .count()
}

/// 丢弃最旧轮次直到低于预算，至少保留最近 1 轮；返回节省的 token。
fn hard_trim(messages: &mut Vec<ChatMessage>, usable_tokens: usize) -> usize {
    let prefix_len = leading_system_count(messages);
    let prefix = messages[..prefix_len].to_vec();
    let mut groups = split_rounds(&messages[prefix_len..]);
    let before = estimate_messages_tokens(messages);
    let mut removed = false;
    while groups.len() > 1
        && estimate_messages_tokens(&flatten_groups(&prefix, &groups)) > usable_tokens
    {
        groups.remove(0);
        removed = true;
    }
    if !removed {
        return 0;
    }

    let mut rebuilt = prefix;
    if !rebuilt
        .iter()
        .any(|message| message.content.as_deref() == Some(OMITTED_NOTICE))
    {
        rebuilt.push(system_message(OMITTED_NOTICE.to_string()));
    }
    rebuilt.extend(groups.into_iter().flatten());
    let after = estimate_messages_tokens(&rebuilt);
    *messages = rebuilt;
    before.saturating_sub(after)
}

fn flatten_groups(prefix: &[ChatMessage], groups: &[Vec<ChatMessage>]) -> Vec<ChatMessage> {
    let mut messages = prefix.to_vec();
    messages.extend(groups.iter().flatten().cloned());
    messages
}

/// 仍超预算时，把单条消息的中部截断并标注。
fn truncate_oversized_messages(messages: &mut [ChatMessage], usable_tokens: usize) {
    if messages.is_empty() {
        return;
    }
    let per_message_budget = (usable_tokens / messages.len()).max(MIN_MESSAGE_BUDGET);
    for message in messages
        .iter_mut()
        .filter(|message| message.role != ChatRole::System)
    {
        truncate_message_to_budget(message, per_message_budget);
    }
}

fn truncate_message_to_budget(message: &mut ChatMessage, budget: usize) {
    if estimate_text_tokens(message.content.as_deref().unwrap_or_default()) + 4 <= budget {
        return;
    }
    let Some(content) = message.content.as_mut() else {
        return;
    };
    let chars = content.chars().collect::<Vec<_>>();
    let mut keep = chars.len();
    loop {
        let head = keep / 2;
        let tail = keep - head;
        let mut candidate = chars[..head].iter().collect::<String>();
        candidate.push_str(TRUNCATED_MARKER);
        candidate.extend(chars[chars.len() - tail..].iter());
        *content = candidate;
        if estimate_text_tokens(content.as_str()) + 4 <= budget || keep <= 8 {
            break;
        }
        keep /= 2;
    }
}

fn truncate_chars(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let mut truncated = text.chars().take(limit).collect::<String>();
    truncated.push_str(TRUNCATED_MARKER);
    truncated
}

fn system_message(content: String) -> ChatMessage {
    ChatMessage {
        role: ChatRole::System,
        content: Some(content),
        media: Vec::new(),
        tool_calls: None,
        tool_call_id: None,
    }
}

/// 识别 provider 返回的上下文超限文案（大小写不敏感）。
pub fn is_context_limit_error(err: &AppError) -> bool {
    let AppError::Llm(message) = err else {
        return false;
    };
    let lower = message.to_lowercase();
    [
        "context length",
        "context_length_exceeded",
        "maximum context",
        "max context",
        "too many tokens",
        "prompt is too long",
        "context window",
        "reduce the length",
        "上下文长度",
        "上下文超出",
        "超出上下文",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
}

#[cfg(test)]
mod tests {
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::llm::provider::ChatEventStream;
    use crate::store::models::{NodeOrigin, NodeStatus};

    enum SummaryOutcome {
        Text(&'static str),
        Fail,
    }

    struct CountingProvider {
        send_once_calls: AtomicUsize,
        outcome: SummaryOutcome,
    }

    impl CountingProvider {
        fn returning(text: &'static str) -> Self {
            Self {
                send_once_calls: AtomicUsize::new(0),
                outcome: SummaryOutcome::Text(text),
            }
        }

        fn failing() -> Self {
            Self {
                send_once_calls: AtomicUsize::new(0),
                outcome: SummaryOutcome::Fail,
            }
        }

        fn calls(&self) -> usize {
            self.send_once_calls.load(Ordering::SeqCst)
        }
    }

    impl ChatProvider for CountingProvider {
        fn provider_id(&self) -> &'static str {
            "counting"
        }

        fn send_stream(
            &self,
            _request: ChatRequest,
        ) -> Pin<Box<dyn Future<Output = AppResult<ChatEventStream>> + Send + '_>> {
            Box::pin(async { Err(AppError::Internal("装配阶段不应发起流式请求".into())) })
        }

        fn send_once(
            &self,
            _request: ChatRequest,
        ) -> Pin<Box<dyn Future<Output = AppResult<String>> + Send + '_>> {
            self.send_once_calls.fetch_add(1, Ordering::SeqCst);
            let result = match &self.outcome {
                SummaryOutcome::Text(text) => Ok((*text).to_string()),
                SummaryOutcome::Fail => Err(AppError::Llm("摘要模型不可用".into())),
            };
            Box::pin(async move { result })
        }
    }

    fn model(context_window: i64, max_tokens: Option<i64>) -> AgentModel {
        AgentModel {
            model: "fake-model".into(),
            temperature: 0.0,
            max_tokens,
            context_window,
            model_config_id: "cfg-1".into(),
            reasoning: None,
            extra_params: Default::default(),
            allows_image: true,
        }
    }

    fn node(id: &str, role: ChatRole, content: &str) -> ConversationNode {
        ConversationNode {
            id: id.into(),
            conversation_id: "c1".into(),
            parent_id: None,
            role,
            content: content.into(),
            reasoning_content: String::new(),
            status: NodeStatus::Complete,
            origin: NodeOrigin::Generated,
            copied_from_node_id: None,
            tool_calls: vec![],
            blocks: vec![],
            process_items: vec![],
            attachments: vec![],
            error_message: None,
            generation_meta: serde_json::json!({}),
            created_at: 0,
            updated_at: 0,
            seq: 1,
        }
    }

    fn tool_path(tool_result_count: usize) -> Vec<ConversationNode> {
        let mut protocol = Vec::new();
        for index in 0..tool_result_count {
            protocol.push(serde_json::json!({
                "role": "assistant",
                "content": null,
                "tool_calls": [{
                    "id": format!("call_{index}"),
                    "name": "builtin-echo__echo",
                    "arguments": "{}"
                }],
                "tool_call_id": null
            }));
            protocol.push(serde_json::json!({
                "role": "tool",
                "content": "结".repeat(100),
                "tool_calls": null,
                "tool_call_id": format!("call_{index}")
            }));
        }
        let mut assistant = node("a1", ChatRole::Assistant, "");
        assistant.generation_meta = serde_json::json!({ "protocol_messages": protocol });
        vec![node("u1", ChatRole::User, "调工具"), assistant]
    }

    fn rounds_path(old_chars: usize, recent_chars: usize) -> Vec<ConversationNode> {
        vec![
            node("u1", ChatRole::User, "旧问题"),
            node("a1", ChatRole::Assistant, &"旧".repeat(old_chars)),
            node("u2", ChatRole::User, "最近问题一"),
            node("a2", ChatRole::Assistant, &"近".repeat(recent_chars)),
            node("u3", ChatRole::User, "最近问题二"),
            node("a3", ChatRole::Assistant, &"答".repeat(recent_chars)),
        ]
    }

    #[tokio::test]
    async fn micro_compaction_keeps_recent_three_tool_results() {
        let provider = CountingProvider::returning("摘要");
        let cache = CompactionCache::new();
        let path = tool_path(5);
        let assembly = assemble_context(
            &provider,
            &model(1100, Some(100)),
            &cache,
            "c1",
            "a1",
            &path,
            false,
            None,
            &PromptContext::from_memory_enabled(true),
            MediaCapability::FULL,
        )
        .await
        .expect("装配应成功");

        let tool_contents = assembly
            .messages
            .iter()
            .filter(|message| message.role == ChatRole::Tool)
            .map(|message| message.content.clone().unwrap_or_default())
            .collect::<Vec<_>>();
        assert_eq!(tool_contents.len(), 5);
        assert_eq!(
            tool_contents[..2],
            vec![MICRO_TOOL_PLACEHOLDER.to_string(), MICRO_TOOL_PLACEHOLDER.to_string()]
        );
        assert!(tool_contents[2..].iter().all(|content| content != MICRO_TOOL_PLACEHOLDER));
        assert!(
            assembly
                .events
                .iter()
                .any(|event| event.kind == ContextCompactionKind::Micro && event.saved_tokens > 0)
        );
        assert_eq!(provider.calls(), 0, "微压缩后未超阈值，不应请求摘要");
    }

    #[tokio::test]
    async fn summary_compaction_keeps_recent_rounds_and_injects_system_message() {
        let provider = CountingProvider::returning("早前讨论过旧问题。");
        let cache = CompactionCache::new();
        let path = rounds_path(600, 200);
        // 系统提示词包含固定的记忆规则，按实际装配结果推算窗口，
        // 保证「触发摘要、但摘要后不再硬裁剪」的预算关系稳定。
        let path_tokens = estimate_messages_tokens(&prompt_builder::build_request_messages(&path, &PromptContext::from_memory_enabled(true)));
        let window = 4096 + path_tokens as i64;
        let assembly = assemble_context(
            &provider,
            &model(window, None),
            &cache,
            "c1",
            "a3",
            &path,
            false,
            None,
            &PromptContext::from_memory_enabled(true),
            MediaCapability::FULL,
        )
        .await
        .expect("装配应成功");

        assert_eq!(provider.calls(), 1);
        assert_eq!(assembly.messages[0].role, ChatRole::System);
        let summary = assembly.messages[1].content.clone().expect("应有摘要消息");
        assert_eq!(assembly.messages[1].role, ChatRole::System);
        assert!(summary.starts_with(SUMMARY_PREFIX));
        assert!(summary.contains("早前讨论过旧问题。"));
        assert!(
            !assembly
                .messages
                .iter()
                .any(|message| message.content.as_deref() == Some(&"旧".repeat(600)))
        );
        assert!(
            assembly
                .messages
                .iter()
                .any(|message| message.content.as_deref() == Some("最近问题一"))
        );
        assert!(
            assembly
                .messages
                .iter()
                .any(|message| message.content.as_deref() == Some("最近问题二"))
        );
        assert!(
            assembly
                .events
                .iter()
                .any(|event| event.kind == ContextCompactionKind::Summary && event.saved_tokens > 0)
        );
    }

    #[tokio::test]
    async fn summary_failure_falls_back_to_hard_trim_without_error() {
        let provider = CountingProvider::failing();
        let cache = CompactionCache::new();
        let path = rounds_path(600, 200);
        let assembly = assemble_context(
            &provider,
            &model(2000, None),
            &cache,
            "c1",
            "a3",
            &path,
            false,
            None,
            &PromptContext::from_memory_enabled(true),
            MediaCapability::FULL,
        )
        .await
        .expect("摘要失败不应让装配报错");

        assert!(
            assembly
                .messages
                .iter()
                .any(|message| message.content.as_deref() == Some(OMITTED_NOTICE))
        );
        assert!(
            !assembly
                .messages
                .iter()
                .any(|message| message.content.as_deref() == Some(&"旧".repeat(600)))
        );
        assert_eq!(assembly.messages[0].role, ChatRole::System);
        assert!(
            assembly
                .events
                .iter()
                .any(|event| event.kind == ContextCompactionKind::Summary)
        );
    }

    #[tokio::test]
    async fn cached_summary_is_reused_without_calling_provider_again() {
        let provider = CountingProvider::returning("缓存摘要");
        let cache = CompactionCache::new();
        let path = rounds_path(600, 200);
        let model = model(2000, None);

        let first = assemble_context(
            &provider,
            &model,
            &cache,
            "c1",
            "a3",
            &path,
            false,
            None,
            &PromptContext::from_memory_enabled(true),
            MediaCapability::FULL,
        )
            .await
            .expect("首次装配应成功");
        let second = assemble_context(
            &provider,
            &model,
            &cache,
            "c1",
            "a3",
            &path,
            false,
            None,
            &PromptContext::from_memory_enabled(true),
            MediaCapability::FULL,
        )
            .await
            .expect("二次装配应成功");

        assert_eq!(provider.calls(), 1, "同键装配应复用缓存摘要");
        assert_eq!(first.messages.len(), second.messages.len());
        assert_eq!(
            first.messages[1].content.as_deref(),
            second.messages[1].content.as_deref()
        );
    }

    #[tokio::test]
    async fn force_summary_runs_even_below_threshold_and_keeps_one_round() {
        let provider = CountingProvider::returning("强制摘要");
        let cache = CompactionCache::new();
        let path = rounds_path(10, 10);
        let assembly = assemble_context(
            &provider,
            &model(65536, None),
            &cache,
            "c1",
            "a3",
            &path,
            true,
            None,
            &PromptContext::from_memory_enabled(true),
            MediaCapability::FULL,
        )
        .await
        .expect("强制摘要应成功");

        assert_eq!(provider.calls(), 1);
        assert_eq!(
            assembly.messages[1].content.as_deref(),
            Some("[上下文压缩摘要]\n强制摘要")
        );
        assert!(
            !assembly
                .messages
                .iter()
                .any(|message| message.content.as_deref() == Some("最近问题一"))
        );
        assert!(
            assembly
                .messages
                .iter()
                .any(|message| message.content.as_deref() == Some("最近问题二"))
        );
    }

    #[tokio::test]
    async fn assembly_does_not_modify_path_nodes() {
        let provider = CountingProvider::returning("摘要");
        let cache = CompactionCache::new();
        let path = rounds_path(600, 200);
        let snapshot = path
            .iter()
            .map(|node| (node.id.clone(), node.content.clone()))
            .collect::<Vec<_>>();

        let _ = assemble_context(
            &provider,
            &model(2000, None),
            &cache,
            "c1",
            "a3",
            &path,
            false,
            None,
            &PromptContext::from_memory_enabled(true),
            MediaCapability::FULL,
        )
        .await
        .expect("装配应成功");

        let after = path
            .iter()
            .map(|node| (node.id.clone(), node.content.clone()))
            .collect::<Vec<_>>();
        assert_eq!(snapshot, after);
    }

    #[test]
    fn recall_block_is_appended_only_to_latest_user_message() {
        let mut messages = vec![
            system_message("系统提示词".to_string()),
            ChatMessage {
                role: ChatRole::User,
                content: Some("第一条".to_string()),
                media: Vec::new(),
                tool_calls: None,
                tool_call_id: None,
            },
            ChatMessage {
                role: ChatRole::Assistant,
                content: Some("回答".to_string()),
                media: Vec::new(),
                tool_calls: None,
                tool_call_id: None,
            },
            ChatMessage {
                role: ChatRole::User,
                content: Some("第二条".to_string()),
                media: Vec::new(),
                tool_calls: None,
                tool_call_id: None,
            },
        ];

        assert!(append_recall_to_latest_user(
            &mut messages,
            Some("【相关长期记忆】")
        ));
        assert_eq!(messages[0].content.as_deref(), Some("系统提示词"));
        assert_eq!(messages[1].content.as_deref(), Some("第一条"));
        assert_eq!(
            messages[3].content.as_deref(),
            Some("第二条\n\n【相关长期记忆】")
        );
    }

    #[test]
    fn recall_injection_ignores_empty_block_and_missing_user() {
        let mut messages = vec![system_message("系统提示词".to_string())];
        assert!(!append_recall_to_latest_user(&mut messages, None));
        assert!(!append_recall_to_latest_user(&mut messages, Some("   ")));
        assert_eq!(messages[0].content.as_deref(), Some("系统提示词"));

        let mut user_message = vec![ChatMessage {
            role: ChatRole::User,
            content: None,
            media: Vec::new(),
            tool_calls: None,
            tool_call_id: None,
        }];
        assert!(append_recall_to_latest_user(
            &mut user_message,
            Some("召回块")
        ));
        assert_eq!(user_message[0].content.as_deref(), Some("召回块"));
    }

    #[tokio::test]
    async fn assemble_context_injects_recall_block_without_touching_nodes() {
        let provider = CountingProvider::returning("摘要");
        let cache = CompactionCache::new();
        let path = vec![
            node("u1", ChatRole::User, "旧问题"),
            node("a1", ChatRole::Assistant, "旧回答"),
            node("u2", ChatRole::User, "最新问题"),
        ];
        let snapshot = path
            .iter()
            .map(|node| (node.id.clone(), node.content.clone()))
            .collect::<Vec<_>>();

        let assembly = assemble_context(
            &provider,
            &model(65536, None),
            &cache,
            "c1",
            "u2",
            &path,
            false,
            Some("【相关长期记忆】\n- 用户对花生过敏"),
            &PromptContext::from_memory_enabled(true),
            MediaCapability::FULL,
        )
        .await
        .expect("装配应成功");

        assert_eq!(
            assembly.messages[0].role,
            ChatRole::System,
            "系统提示词位置不变"
        );
        assert!(!assembly.messages[0]
            .content
            .as_deref()
            .unwrap_or_default()
            .contains("用户对花生过敏"));
        let last_user = assembly
            .messages
            .iter()
            .rev()
            .find(|message| message.role == ChatRole::User)
            .expect("应有用户消息");
        assert_eq!(
            last_user.content.as_deref(),
            Some("最新问题\n\n【相关长期记忆】\n- 用户对花生过敏")
        );
        assert_eq!(
            snapshot,
            path.iter()
                .map(|node| (node.id.clone(), node.content.clone()))
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn context_limit_errors_are_recognized() {
        assert!(is_context_limit_error(&AppError::Llm(
            "This model's maximum context length is 8192 tokens".into()
        )));
        assert!(is_context_limit_error(&AppError::Llm(
            "error code: context_length_exceeded".into()
        )));
        assert!(is_context_limit_error(&AppError::Llm(
            "prompt is too long: 9000 tokens".into()
        )));
        assert!(is_context_limit_error(&AppError::Llm("上下文长度超出限制".into())));
        assert!(!is_context_limit_error(&AppError::Llm(
            "HTTP 500: internal error".into()
        )));
        assert!(!is_context_limit_error(&AppError::Mcp(
            "context window unavailable".into()
        )));
    }

    #[test]
    fn long_single_message_is_truncated_in_the_middle() {
        let mut message = ChatMessage {
            role: ChatRole::User,
            content: Some("头".to_string() + &"中".repeat(4000) + "尾"),
            media: Vec::new(),
            tool_calls: None,
            tool_call_id: None,
        };
        truncate_message_to_budget(&mut message, 100);
        let content = message.content.expect("应有内容");
        assert!(content.starts_with('头'));
        assert!(content.ends_with('尾'));
        assert!(content.contains(TRUNCATED_MARKER));
        assert!(estimate_text_tokens(&content) + 4 <= 100);
    }

    #[test]
    fn cache_invalidate_only_drops_target_conversation() {
        let cache = CompactionCache::new();
        cache.put("c1", "a1", "m1", "gpt-a", "摘要一".into());
        cache.put("c2", "a1", "m1", "gpt-a", "摘要二".into());
        cache.invalidate_conversation("c1");
        assert!(cache.get("c1", "a1", "m1", "gpt-a").is_none());
        assert_eq!(cache.get("c2", "a1", "m1", "gpt-a").as_deref(), Some("摘要二"));
        cache.clear();
        assert!(cache.get("c2", "a1", "m1", "gpt-a").is_none());
    }
}
