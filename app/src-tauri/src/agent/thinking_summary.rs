//! 思考过程（thinking）异步摘要 `side_task`。
//!
//! 设计约束：
//! - thinking 原文不直接进入主对话区摘要行，而是由本异步任务按配置定时采样并生成一句短摘要；
//! - 默认每 10s 触发一次，取最近 6s 窗口内尚未摘要的 thinking 文本生成摘要；
//! - thinking 段结束或本轮结束时，使用一次 `side_task` 对本段完整思考文本进行完整补摘，避免遗漏；
//! - 全程异步、可取消、兼容原始响应 JSON 解析，失败自动降级到本地轻量提取，绝不阻塞主生成流。

use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::llm::provider::{ChatMessage, ChatProvider, ChatRequest};
use crate::session::now_millis;
use crate::store::models::{
    BehaviorType, ChatRole, SummaryItem, SummaryItemDetail, SummarySource, ThinkingNavPoint,
    ThinkingSummaryStrategy,
};

const THINKING_SUMMARY_SYSTEM_PROMPT: &str = "你是对话助手的进度摘要器。\
请将下面这段 AI 内部思考内容提炼成一句非常简短、自然、面向用户的中文进度说明（8到18个字，不要句号、不要引号、不要解释、不要Markdown），\
描述 AI 当前正在做什么，例如：「正在梳理今天的待办优先级」「正在核对时间安排细节」。只输出这一句话。";

/// 单次摘要模型调用超时，避免慢接口拖住收尾。
const SUMMARY_CALL_TIMEOUT: Duration = Duration::from_secs(8);
/// 结束收口等待后台完整补摘完成的上限时间。
const FINISH_WAIT_TIMEOUT: Duration = Duration::from_secs(6);
/// 定时采样触发所需的最小字符数，过滤极短碎片。
const MIN_TICK_CHARS: usize = 16;
/// 定时窗口摘要送入模型的最大字符数。
const WINDOW_EXCERPT_MAX_CHARS: usize = 1200;
/// 思考段结束完整补摘送入模型的最大字符数（超长保留首尾以覆盖起承与结论）。
const FULL_BACKFILL_MAX_CHARS: usize = 4000;
const FULL_BACKFILL_HEAD_CHARS: usize = 1500;
const FULL_BACKFILL_TAIL_CHARS: usize = 2400;

#[derive(Debug, Clone)]
pub struct ThinkingSummaryOptions {
    pub strategy: ThinkingSummaryStrategy,
    pub interval: Duration,
    pub window: Duration,
    pub model: String,
    pub extra_params: serde_json::Map<String, serde_json::Value>,
}

struct TimedChunk {
    at: Instant,
    text: String,
}

/// 一段连续思考的状态：共享同一条 `SummaryItem.id`，避免异常拆分成多条思考块。
struct ThinkingSegment {
    summary_id: String,
    created_at: i64,
    chunks: Vec<TimedChunk>,
    /// 定时窗口采样游标；仅用于追加过程导航摘要，不清空也不改动原文。
    window_covered_count: usize,
    nav_points: Vec<ThinkingNavPoint>,
}

impl ThinkingSegment {
    fn new() -> Self {
        Self {
            summary_id: format!("sum_think_{}", uuid::Uuid::new_v4()),
            created_at: now_millis(),
            chunks: Vec::new(),
            window_covered_count: 0,
            nav_points: Vec::new(),
        }
    }

    /// 原样拼接当前连续思考段的全部原文，不做删改、裁剪或分块。
    fn full_raw_text(&self) -> String {
        let mut text = String::new();
        for chunk in &self.chunks {
            text.push_str(&chunk.text);
        }
        text
    }
}

enum Command {
    Delta { at: Instant, text: String },
    FlushSegment,
    Finish(tokio::sync::oneshot::Sender<()>),
}

/// 异步思考摘要器句柄：主循环只做非阻塞 `push_delta` / `flush_segment` / `finish`。
pub struct ThinkingSummarizer {
    tx: mpsc::UnboundedSender<Command>,
    cancel: CancellationToken,
    handle: Option<tokio::task::JoinHandle<()>>,
}

impl ThinkingSummarizer {
    pub fn spawn(
        round_id: String,
        provider: Option<Arc<dyn ChatProvider>>,
        options: ThinkingSummaryOptions,
        parent_cancel: CancellationToken,
    ) -> (Self, mpsc::UnboundedReceiver<SummaryItem>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let (item_tx, item_rx) = mpsc::unbounded_channel();
        let cancel = parent_cancel.child_token();
        let task_cancel = cancel.clone();
        let handle = tokio::spawn(async move {
            run_side_task(round_id, provider, options, item_tx, rx, task_cancel).await;
        });
        (
            Self {
                tx,
                cancel,
                handle: Some(handle),
            },
            item_rx,
        )
    }

    /// 喂入一段流式 thinking 增量（非阻塞）。
    pub fn push_delta(&self, text: &str) {
        if text.is_empty() {
            return;
        }
        let _ = self.tx.send(Command::Delta {
            at: Instant::now(),
            text: text.to_string(),
        });
    }

    /// 当前 thinking 段结束（例如模型开始调用工具或输出正文）时，异步补摘剩余未覆盖文本。
    pub fn flush_segment(&self) {
        let _ = self.tx.send(Command::FlushSegment);
    }

    /// 本轮结束前执行最后一次完整补摘（若当前思考段尚未补摘）并等待收口（受上限时间与取消令牌保护）。
    pub async fn finish(mut self) {
        if !self.cancel.is_cancelled() {
            let (done_tx, done_rx) = tokio::sync::oneshot::channel();
            if self.tx.send(Command::Finish(done_tx)).is_ok() {
                let _ = tokio::time::timeout(FINISH_WAIT_TIMEOUT, done_rx).await;
            }
        }
        self.cancel.cancel();
        if let Some(handle) = self.handle.take() {
            handle.abort();
            let _ = handle.await;
        }
    }

    /// 立即取消并回收后台任务（用于用户中断或出错）。
    pub fn cancel_now(&mut self) {
        self.cancel.cancel();
        if let Some(handle) = self.handle.take() {
            handle.abort();
        }
    }
}

impl Drop for ThinkingSummarizer {
    fn drop(&mut self) {
        self.cancel_now();
    }
}

async fn run_side_task(
    round_id: String,
    provider: Option<Arc<dyn ChatProvider>>,
    options: ThinkingSummaryOptions,
    item_tx: mpsc::UnboundedSender<SummaryItem>,
    mut rx: mpsc::UnboundedReceiver<Command>,
    cancel: CancellationToken,
) {
    let mut current_segment: Option<ThinkingSegment> = None;
    let mut has_active_thinking = false;
    let mut ticker = tokio::time::interval(options.interval.max(Duration::from_millis(500)));
    // 跳过第 0 次立刻触发，从首个完整周期后再开始定时采样。
    ticker.tick().await;

    loop {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => break,
            cmd = rx.recv() => {
                match cmd {
                    Some(Command::Delta { at, text }) => {
                        if options.strategy == ThinkingSummaryStrategy::None {
                            continue;
                        }
                        if !has_active_thinking {
                            has_active_thinking = true;
                            ticker.reset();
                        }
                        current_segment
                            .get_or_insert_with(ThinkingSegment::new)
                            .chunks
                            .push(TimedChunk { at, text });
                    }
                    Some(Command::FlushSegment) => {
                        has_active_thinking = false;
                        if options.strategy == ThinkingSummaryStrategy::None {
                            current_segment = None;
                            continue;
                        }
                        if let Some(segment) = current_segment.take() {
                            finalize_thinking_segment(
                                &round_id,
                                provider.as_ref(),
                                &options,
                                &item_tx,
                                segment,
                                &cancel,
                            )
                            .await;
                        }
                    }
                    Some(Command::Finish(ack)) => {
                        if options.strategy != ThinkingSummaryStrategy::None
                            && let Some(segment) = current_segment.take()
                        {
                            finalize_thinking_segment(
                                &round_id,
                                provider.as_ref(),
                                &options,
                                &item_tx,
                                segment,
                                &cancel,
                            )
                            .await;
                        }
                        let _ = ack.send(());
                        break;
                    }
                    None => break,
                }
            }
            _ = ticker.tick(), if options.strategy == ThinkingSummaryStrategy::Realtime && has_active_thinking => {
                if let Some(segment) = current_segment.as_mut()
                    && let Some((window_text, char_offset)) =
                        take_window_unsummarized(segment, options.window)
                {
                    emit_window_nav_update(
                        &round_id,
                        provider.as_ref(),
                        &options,
                        &item_tx,
                        segment,
                        window_text,
                        char_offset,
                        &cancel,
                    )
                    .await;
                }
            }
        }
    }
}

/// 取最近 `window` 窗口内尚未摘要的 thinking 文本及其在整段原文中的起始字符偏移，
/// 仅推进定时采样游标，保留完整原文不变。
fn take_window_unsummarized(
    segment: &mut ThinkingSegment,
    window: Duration,
) -> Option<(String, usize)> {
    if segment.window_covered_count >= segment.chunks.len() {
        return None;
    }
    let now = Instant::now();
    let cutoff = now.checked_sub(window);
    let mut first_idx: Option<usize> = None;
    let mut text = String::new();
    for (rel_idx, chunk) in segment.chunks[segment.window_covered_count..]
        .iter()
        .enumerate()
    {
        if cutoff.is_none_or(|limit| chunk.at >= limit) {
            if first_idx.is_none() {
                first_idx = Some(segment.window_covered_count + rel_idx);
            }
            text.push_str(&chunk.text);
        }
    }
    if text.trim().is_empty() {
        first_idx = Some(segment.window_covered_count);
        for chunk in &segment.chunks[segment.window_covered_count..] {
            text.push_str(&chunk.text);
        }
    }
    let trimmed = text.trim();
    if trimmed.chars().count() < MIN_TICK_CHARS {
        return None;
    }
    let start_idx = first_idx.unwrap_or(segment.window_covered_count);
    let char_offset: usize = segment.chunks[..start_idx]
        .iter()
        .map(|chunk| chunk.text.chars().count())
        .sum();
    segment.window_covered_count = segment.chunks.len();
    Some((trimmed.to_string(), char_offset))
}

#[allow(clippy::too_many_arguments)]
async fn emit_window_nav_update(
    round_id: &str,
    provider: Option<&Arc<dyn ChatProvider>>,
    options: &ThinkingSummaryOptions,
    item_tx: &mpsc::UnboundedSender<SummaryItem>,
    segment: &mut ThinkingSegment,
    window_text: String,
    char_offset: usize,
    cancel: &CancellationToken,
) {
    if cancel.is_cancelled() {
        return;
    }
    let summary_text =
        summarize_thinking_text(provider, options, &window_text, false, cancel).await;
    if cancel.is_cancelled() {
        return;
    }
    segment.nav_points.push(ThinkingNavPoint {
        id: format!("nav_{}", uuid::Uuid::new_v4()),
        text: summary_text.clone(),
        char_offset,
        created_at: now_millis(),
    });
    let item = SummaryItem {
        id: segment.summary_id.clone(),
        round_id: round_id.to_string(),
        text: summary_text,
        behavior: BehaviorType::Thinking,
        intent: None,
        icon: Some("brain".to_string()),
        source: SummarySource::ThinkingSummary,
        detail: Some(SummaryItemDetail {
            thinking: Some(segment.full_raw_text()),
            thinking_nav: segment.nav_points.clone(),
            main_content: None,
            tool_calling: None,
        }),
        created_at: segment.created_at,
    };
    let _ = item_tx.send(item);
}

/// 连续思考段结束时，对完整原始思维链做一次最终摘要，更新同一条 `SummaryItem.text`，
/// 同时保留未修改的完整原文与过程摘要导航锚点。
async fn finalize_thinking_segment(
    round_id: &str,
    provider: Option<&Arc<dyn ChatProvider>>,
    options: &ThinkingSummaryOptions,
    item_tx: &mpsc::UnboundedSender<SummaryItem>,
    segment: ThinkingSegment,
    cancel: &CancellationToken,
) {
    let full_raw = segment.full_raw_text();
    if full_raw.trim().is_empty() || cancel.is_cancelled() {
        return;
    }
    let final_summary =
        summarize_thinking_text(provider, options, &full_raw, true, cancel).await;
    if cancel.is_cancelled() {
        return;
    }
    let item = SummaryItem {
        id: segment.summary_id,
        round_id: round_id.to_string(),
        text: final_summary,
        behavior: BehaviorType::Thinking,
        intent: None,
        icon: Some("brain".to_string()),
        source: SummarySource::ThinkingSummary,
        detail: Some(SummaryItemDetail {
            thinking: Some(full_raw),
            thinking_nav: segment.nav_points,
            main_content: None,
            tool_calling: None,
        }),
        created_at: segment.created_at,
    };
    let _ = item_tx.send(item);
}

async fn summarize_thinking_text(
    provider: Option<&Arc<dyn ChatProvider>>,
    options: &ThinkingSummaryOptions,
    raw_thinking: &str,
    is_full_backfill: bool,
    cancel: &CancellationToken,
) -> String {
    let Some(provider) = provider else {
        return fallback_thinking_summary(raw_thinking);
    };
    let excerpt = if is_full_backfill {
        excerpt_head_tail(raw_thinking, FULL_BACKFILL_MAX_CHARS)
    } else {
        truncate_chars(raw_thinking, WINDOW_EXCERPT_MAX_CHARS)
    };
    let request = ChatRequest {
        model: options.model.clone(),
        messages: vec![
            ChatMessage {
                role: ChatRole::System,
                content: Some(THINKING_SUMMARY_SYSTEM_PROMPT.to_string()),
                media: Vec::new(),
                tool_calls: None,
                tool_call_id: None,
            },
            ChatMessage {
                role: ChatRole::User,
                content: Some(excerpt),
                media: Vec::new(),
                tool_calls: None,
                tool_call_id: None,
            },
        ],
        temperature: 0.2,
        max_tokens: Some(256),
        stream: false,
        tools: None,
        tool_choice: Some("none".to_string()),
        reasoning: None,
        extra_params: options.extra_params.clone(),
    };

    let result = tokio::select! {
        biased;
        _ = cancel.cancelled() => return fallback_thinking_summary(raw_thinking),
        res = tokio::time::timeout(SUMMARY_CALL_TIMEOUT, provider.send_once(request)) => res,
    };

    match result {
        Ok(Ok(text)) => extract_once_response_text(&text)
            .and_then(|extracted| clean_summary_line(&extracted))
            .unwrap_or_else(|| fallback_thinking_summary(raw_thinking)),
        Ok(Err(err)) => {
            tracing::debug!(error = %err, "thinking 摘要模型调用失败，降级到本地摘要");
            fallback_thinking_summary(raw_thinking)
        }
        Err(_) => {
            tracing::debug!("thinking 摘要模型调用超时，降级到本地摘要");
            fallback_thinking_summary(raw_thinking)
        }
    }
}

/// 兼容 `ChatProvider::send_once` 返回原始 HTTP JSON（Chat Completions / Responses API）
/// 或纯文本两种形态；若为 JSON 但未含有效助手文本（或 JSON 损坏），返回 None 交由本地兜底，
/// 避免把 `{"id":"..."}` 这类响应元数据漏进 UI。
pub(crate) fn extract_once_response_text(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if !trimmed.starts_with('{') {
        return Some(trimmed.to_string());
    }
    let value: serde_json::Value = serde_json::from_str(trimmed).ok()?;

    // OpenAI Chat Completions 响应格式
    if let Some(content) = value
        .get("choices")
        .and_then(|choices| choices.get(0))
        .and_then(|choice| choice.get("message"))
        .and_then(|message| message.get("content"))
    {
        return extract_content_value(content);
    }

    // OpenAI Responses API 响应格式
    if let Some(output_text) = value.get("output_text").and_then(serde_json::Value::as_str) {
        let output_text = output_text.trim();
        if !output_text.is_empty() {
            return Some(output_text.to_string());
        }
    }
    if let Some(outputs) = value.get("output").and_then(serde_json::Value::as_array) {
        let mut collected = String::new();
        for item in outputs {
            if item.get("type").and_then(serde_json::Value::as_str) == Some("reasoning") {
                continue;
            }
            if let Some(parts) = item.get("content").and_then(serde_json::Value::as_array) {
                for part in parts {
                    let part_type = part.get("type").and_then(serde_json::Value::as_str);
                    if matches!(part_type, Some("output_text") | Some("text") | None)
                        && let Some(text) = part.get("text").and_then(serde_json::Value::as_str)
                    {
                        collected.push_str(text);
                    }
                }
            }
        }
        let collected = collected.trim();
        if !collected.is_empty() {
            return Some(collected.to_string());
        }
    }

    None
}

fn extract_content_value(value: &serde_json::Value) -> Option<String> {
    if let Some(text) = value.as_str() {
        let text = text.trim();
        return if text.is_empty() {
            None
        } else {
            Some(text.to_string())
        };
    }
    if let Some(parts) = value.as_array() {
        let mut collected = String::new();
        for part in parts {
            if let Some(text) = part.get("text").and_then(serde_json::Value::as_str) {
                collected.push_str(text);
            }
        }
        let collected = collected.trim();
        return if collected.is_empty() {
            None
        } else {
            Some(collected.to_string())
        };
    }
    None
}

fn clean_summary_line(raw: &str) -> Option<String> {
    let first_line = raw
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with("```"))?;
    let stripped = first_line
        .trim_matches(|ch: char| matches!(ch, '"' | '\'' | '「' | '」' | '“' | '”' | '。' | '.'))
        .trim();
    if stripped.is_empty() || stripped.starts_with('{') {
        return None;
    }
    Some(truncate_chars(stripped, 28))
}

fn excerpt_head_tail(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    let head: String = text.chars().take(FULL_BACKFILL_HEAD_CHARS).collect();
    let tail: String = text
        .chars()
        .skip(count.saturating_sub(FULL_BACKFILL_TAIL_CHARS))
        .collect();
    format!("{head}\n…\n{tail}")
}

/// 摘要模型不可用时的本地兜底：截取思考首句核心片段。
pub fn fallback_thinking_summary(raw_thinking: &str) -> String {
    let normalized = raw_thinking
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let first_clause = normalized
        .split(['。', '；', '\n', '！', '？'])
        .map(str::trim)
        .find(|part| !part.is_empty())
        .unwrap_or("");
    if first_clause.is_empty() {
        return "正在深入思考中".to_string();
    }
    truncate_chars(first_clause, 24)
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let prefix: String = text.chars().take(max_chars).collect();
    format!("{prefix}…")
}

#[cfg(test)]
mod tests {
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::error::{AppError, AppResult};
    use crate::llm::provider::ChatEventStream;

    struct FakeSummaryProvider {
        reply: Option<&'static str>,
        calls: AtomicUsize,
    }

    impl ChatProvider for FakeSummaryProvider {
        fn provider_id(&self) -> &'static str {
            "fake-summary"
        }

        fn send_stream(
            &self,
            _request: ChatRequest,
        ) -> Pin<Box<dyn Future<Output = AppResult<ChatEventStream>> + Send + '_>> {
            Box::pin(async { Err(AppError::Internal("not used".into())) })
        }

        fn send_once(
            &self,
            _request: ChatRequest,
        ) -> Pin<Box<dyn Future<Output = AppResult<String>> + Send + '_>> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let reply = self.reply;
            Box::pin(async move {
                match reply {
                    Some(text) => Ok(text.to_string()),
                    None => Err(AppError::Llm("summary unavailable".into())),
                }
            })
        }
    }

    #[tokio::test]
    async fn side_task_summarizes_on_flush_and_records_detail_thinking() {
        let provider = Arc::new(FakeSummaryProvider {
            reply: Some("「正在梳理今日待办安排。」"),
            calls: AtomicUsize::new(0),
        });
        let cancel = CancellationToken::new();

        let (summarizer, mut rx) = ThinkingSummarizer::spawn(
            "round-1".into(),
            Some(provider.clone()),
            ThinkingSummaryOptions {
                strategy: ThinkingSummaryStrategy::Realtime,
                interval: Duration::from_secs(10),
                window: Duration::from_secs(6),
                model: "test-model".into(),
                extra_params: Default::default(),
            },
            cancel,
        );

        summarizer.push_delta("用户想知道今天有哪些待办，我需要先查一下日程列表，再按优先级整理。");
        summarizer.finish().await;

        let mut stored = Vec::new();
        while let Ok(item) = rx.try_recv() {
            stored.push(item);
        }

        assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].round_id, "round-1");
        assert_eq!(stored[0].behavior, BehaviorType::Thinking);
        assert_eq!(stored[0].source, SummarySource::ThinkingSummary);
        assert_eq!(stored[0].text, "正在梳理今日待办安排");
        assert!(
            stored[0]
                .detail
                .as_ref()
                .and_then(|d| d.thinking.as_deref())
                .unwrap_or_default()
                .contains("今天有哪些待办")
        );
    }

    #[tokio::test]
    async fn side_task_falls_back_cleanly_when_summary_model_fails() {
        let provider = Arc::new(FakeSummaryProvider {
            reply: None,
            calls: AtomicUsize::new(0),
        });
        let cancel = CancellationToken::new();

        let (summarizer, mut rx) = ThinkingSummarizer::spawn(
            "round-2".into(),
            Some(provider),
            ThinkingSummaryOptions {
                strategy: ThinkingSummaryStrategy::Realtime,
                interval: Duration::from_secs(10),
                window: Duration::from_secs(6),
                model: "test-model".into(),
                extra_params: Default::default(),
            },
            cancel,
        );

        summarizer.push_delta("先确认用户的所在城市，然后再去查询天气信息。");
        summarizer.finish().await;

        let mut stored = Vec::new();
        while let Ok(item) = rx.try_recv() {
            stored.push(item);
        }

        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].text, "先确认用户的所在城市，然后再去查询天气信息");
    }

    #[test]
    fn extract_once_response_handles_json_and_blocks_metadata_leak() {
        let chat_json = r#"{"id":"7dc5e382-d59f-4b13-8a","object":"chat.completion","choices":[{"message":{"role":"assistant","content":"「正在整理简短回应。」"}}]}"#;
        assert_eq!(
            extract_once_response_text(chat_json)
                .and_then(|s| clean_summary_line(&s))
                .as_deref(),
            Some("正在整理简短回应")
        );

        let responses_json = r#"{"id":"resp_1","output":[{"type":"reasoning","summary":[]},{"type":"message","content":[{"type":"output_text","text":"正在核对待办优先级"}]}]}"#;
        assert_eq!(
            extract_once_response_text(responses_json)
                .and_then(|s| clean_summary_line(&s))
                .as_deref(),
            Some("正在核对待办优先级")
        );

        let empty_content_json = r#"{"id":"7dc5e382-d59f-4b13-8a","choices":[{"message":{"role":"assistant","content":""}}]}"#;
        assert_eq!(extract_once_response_text(empty_content_json), None);

        let broken_json = r#"{"id":"7dc5e382-d59f-4b13-8a..."#;
        assert_eq!(extract_once_response_text(broken_json), None);
    }

    #[tokio::test]
    async fn side_task_backfills_full_segment_on_flush_without_duplicates() {
        struct SequenceProvider {
            replies: std::sync::Mutex<std::collections::VecDeque<&'static str>>,
        }
        impl ChatProvider for SequenceProvider {
            fn provider_id(&self) -> &'static str {
                "seq-summary"
            }
            fn send_stream(
                &self,
                _request: ChatRequest,
            ) -> Pin<Box<dyn Future<Output = AppResult<ChatEventStream>> + Send + '_>> {
                Box::pin(async { Err(AppError::Internal("not used".into())) })
            }
            fn send_once(
                &self,
                _request: ChatRequest,
            ) -> Pin<Box<dyn Future<Output = AppResult<String>> + Send + '_>> {
                let next = self
                    .replies
                    .lock()
                    .unwrap()
                    .pop_front()
                    .unwrap_or("最终兜底摘要");
                Box::pin(async move { Ok(next.to_string()) })
            }
        }

        let provider = Arc::new(SequenceProvider {
            replies: std::sync::Mutex::new(std::collections::VecDeque::from([
                "过程导航：理解问题",
                "完整摘要：理解问题并规划简洁回应",
                "第二段完整摘要：确认是否建日程",
            ])),
        });
        let cancel = CancellationToken::new();

        let (summarizer, mut rx) = ThinkingSummarizer::spawn(
            "round-full".into(),
            Some(provider),
            ThinkingSummaryOptions {
                strategy: ThinkingSummaryStrategy::Realtime,
                interval: Duration::from_millis(500),
                window: Duration::from_millis(80),
                model: "test-model".into(),
                extra_params: Default::default(),
            },
            cancel,
        );

        let part1 = "前半段思考：先理解用户的原始问题并确认上下文背景。";
        let part2 = "后半段思考：再给出清晰简短的回应。";
        summarizer.push_delta(part1);
        tokio::time::sleep(Duration::from_millis(620)).await;
        summarizer.push_delta(part2);
        summarizer.flush_segment();

        // 同一思考段结束后再触发第二段思考，应使用新的稳定 id。
        tokio::time::sleep(Duration::from_millis(50)).await;
        let seg2_text = "第二段思考：补充确认用户是否需要创建日程。";
        summarizer.push_delta(seg2_text);
        summarizer.finish().await;

        let mut stored = Vec::new();
        while let Ok(item) = rx.try_recv() {
            stored.push(item);
        }

        // 第 1 段定时采样与最终完整摘要复用同一个 id；第 2 段使用新 id。
        assert!(stored.len() >= 3, "actual items: {}", stored.len());
        let seg1_final = &stored[stored.len() - 2];
        let seg1_nav_update = &stored[0];
        assert_eq!(
            seg1_nav_update.id, seg1_final.id,
            "连续思考段必须复用同一个 SummaryItem.id，不能异常拆块"
        );
        assert_eq!(seg1_final.text, "完整摘要：理解问题并规划简洁回应");
        let seg1_detail = seg1_final.detail.as_ref().expect("应含详情");
        assert_eq!(
            seg1_detail.thinking.as_deref(),
            Some(format!("{part1}{part2}").as_str()),
            "原文必须完整保留且不被修改"
        );
        assert_eq!(seg1_detail.thinking_nav.len(), 1);
        assert_eq!(seg1_detail.thinking_nav[0].text, "过程导航：理解问题");
        assert_eq!(seg1_detail.thinking_nav[0].char_offset, 0);

        let seg2_final = stored.last().expect("应有第二段完整摘要");
        assert_ne!(seg2_final.id, seg1_final.id, "独立思考段应有独立 id");
        assert_eq!(seg2_final.text, "第二段完整摘要：确认是否建日程");
        assert_eq!(
            seg2_final.detail.as_ref().and_then(|d| d.thinking.as_deref()),
            Some(seg2_text)
        );
    }

    #[tokio::test]
    async fn strategy_none_skips_summary_calls_and_items() {
        let provider = Arc::new(FakeSummaryProvider {
            reply: Some("不应调用"),
            calls: AtomicUsize::new(0),
        });
        let cancel = CancellationToken::new();

        let (summarizer, mut rx) = ThinkingSummarizer::spawn(
            "round-none".into(),
            Some(provider.clone()),
            ThinkingSummaryOptions {
                strategy: ThinkingSummaryStrategy::None,
                interval: Duration::from_millis(500),
                window: Duration::from_millis(80),
                model: "test-model".into(),
                extra_params: Default::default(),
            },
            cancel,
        );

        summarizer.push_delta("一段足够长的思考文本，用于验证关闭摘要策略后不会触发请求。");
        summarizer.flush_segment();
        summarizer.finish().await;

        assert_eq!(provider.calls.load(Ordering::SeqCst), 0);
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn strategy_end_only_skips_periodic_window_ticks() {
        let provider = Arc::new(FakeSummaryProvider {
            reply: Some("结束时的完整摘要"),
            calls: AtomicUsize::new(0),
        });
        let cancel = CancellationToken::new();

        let (summarizer, mut rx) = ThinkingSummarizer::spawn(
            "round-end-only".into(),
            Some(provider.clone()),
            ThinkingSummaryOptions {
                strategy: ThinkingSummaryStrategy::EndOnly,
                interval: Duration::from_millis(500),
                window: Duration::from_millis(80),
                model: "test-model".into(),
                extra_params: Default::default(),
            },
            cancel,
        );

        summarizer.push_delta("一段足够长的持续思考内容，等待超过定时周期后也不应产生实时窗口摘要。");
        tokio::time::sleep(Duration::from_millis(620)).await;
        assert_eq!(provider.calls.load(Ordering::SeqCst), 0);

        summarizer.finish().await;
        let mut stored = Vec::new();
        while let Ok(item) = rx.try_recv() {
            stored.push(item);
        }

        assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].text, "结束时的完整摘要");
    }
}
