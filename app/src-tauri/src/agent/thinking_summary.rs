//! 思考过程（thinking）异步摘要 `side_task`。
//!
//! 设计约束：
//! - thinking 原文不直接进入主对话区摘要行，而是由本异步任务按配置定时采样并生成一句短摘要；
//! - 默认每 10s 触发一次，取最近 6s 窗口内尚未摘要的 thinking 文本生成摘要；
//! - thinking 段结束或本轮结束时，对残余未覆盖文本补摘一次，避免遗漏；
//! - 全程异步、可取消、失败自动降级到本地轻量提取，绝不阻塞主生成流。

use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::llm::provider::{ChatMessage, ChatProvider, ChatRequest};
use crate::session::now_millis;
use crate::store::models::{
    BehaviorType, ChatRole, SummaryItem, SummaryItemDetail, SummarySource,
};

const THINKING_SUMMARY_SYSTEM_PROMPT: &str = "你是对话助手的进度摘要器。\
请将下面这段 AI 内部思考内容提炼成一句非常简短、自然、面向用户的中文进度说明（8到18个字，不要句号、不要引号、不要解释、不要Markdown），\
描述 AI 当前正在做什么，例如：「正在梳理今天的待办优先级」「正在核对时间安排细节」。只输出这一句话。";

/// 单次摘要模型调用超时，避免慢接口拖住收尾。
const SUMMARY_CALL_TIMEOUT: Duration = Duration::from_secs(8);
/// 定时采样触发所需的最小字符数，过滤极短碎片。
const MIN_TICK_CHARS: usize = 16;

#[derive(Debug, Clone)]
pub struct ThinkingSummaryOptions {
    pub interval: Duration,
    pub window: Duration,
    pub model: String,
    pub extra_params: serde_json::Map<String, serde_json::Value>,
}

struct TimedChunk {
    at: Instant,
    text: String,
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

    /// 本轮结束前执行最后一次残余补摘并等待收口（受上限时间与取消令牌保护）。
    pub async fn finish(mut self) {
        if !self.cancel.is_cancelled() {
            let (done_tx, done_rx) = tokio::sync::oneshot::channel();
            if self.tx.send(Command::Finish(done_tx)).is_ok() {
                let _ = tokio::time::timeout(Duration::from_secs(4), done_rx).await;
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
    let mut chunks: Vec<TimedChunk> = Vec::new();
    let mut covered_count: usize = 0;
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
                        if !has_active_thinking {
                            has_active_thinking = true;
                            ticker.reset();
                        }
                        chunks.push(TimedChunk { at, text });
                    }
                    Some(Command::FlushSegment) => {
                        has_active_thinking = false;
                        if let Some(raw) = take_remaining_unsummarized(&chunks, &mut covered_count) {
                            emit_thinking_summary(
                                &round_id,
                                provider.as_ref(),
                                &options,
                                &item_tx,
                                raw,
                                &cancel,
                            )
                            .await;
                        }
                    }
                    Some(Command::Finish(ack)) => {
                        if let Some(raw) = take_remaining_unsummarized(&chunks, &mut covered_count) {
                            emit_thinking_summary(
                                &round_id,
                                provider.as_ref(),
                                &options,
                                &item_tx,
                                raw,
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
            _ = ticker.tick(), if has_active_thinking => {
                if let Some(raw) = take_window_unsummarized(&chunks, &mut covered_count, options.window) {
                    emit_thinking_summary(
                        &round_id,
                        provider.as_ref(),
                        &options,
                        &item_tx,
                        raw,
                        &cancel,
                    )
                    .await;
                }
            }
        }
    }
}

/// 取最近 `window` 窗口内尚未摘要的 thinking 文本，并将游标推进到当前末尾。
fn take_window_unsummarized(
    chunks: &[TimedChunk],
    covered_count: &mut usize,
    window: Duration,
) -> Option<String> {
    if *covered_count >= chunks.len() {
        return None;
    }
    let now = Instant::now();
    let cutoff = now.checked_sub(window);
    let mut text = String::new();
    for chunk in &chunks[*covered_count..] {
        if cutoff.is_none_or(|limit| chunk.at >= limit) {
            text.push_str(&chunk.text);
        }
    }
    if text.trim().is_empty() {
        for chunk in &chunks[*covered_count..] {
            text.push_str(&chunk.text);
        }
    }
    let trimmed = text.trim();
    if trimmed.chars().count() < MIN_TICK_CHARS {
        return None;
    }
    *covered_count = chunks.len();
    Some(trimmed.to_string())
}

/// 段结束或本轮结束时，补摘全部残余未覆盖的 thinking 文本。
fn take_remaining_unsummarized(
    chunks: &[TimedChunk],
    covered_count: &mut usize,
) -> Option<String> {
    if *covered_count >= chunks.len() {
        return None;
    }
    let mut text = String::new();
    for chunk in &chunks[*covered_count..] {
        text.push_str(&chunk.text);
    }
    *covered_count = chunks.len();
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.to_string())
}

async fn emit_thinking_summary(
    round_id: &str,
    provider: Option<&Arc<dyn ChatProvider>>,
    options: &ThinkingSummaryOptions,
    item_tx: &mpsc::UnboundedSender<SummaryItem>,
    raw_thinking: String,
    cancel: &CancellationToken,
) {
    if cancel.is_cancelled() {
        return;
    }
    let summary_text = summarize_thinking_text(provider, options, &raw_thinking, cancel).await;
    if cancel.is_cancelled() {
        return;
    }
    let item = SummaryItem {
        id: format!("sum_{}", uuid::Uuid::new_v4()),
        round_id: round_id.to_string(),
        text: summary_text,
        behavior: BehaviorType::Thinking,
        intent: None,
        icon: Some("brain".to_string()),
        source: SummarySource::ThinkingSummary,
        detail: Some(SummaryItemDetail {
            thinking: Some(raw_thinking),
            main_content: None,
            tool_calling: None,
        }),
        created_at: now_millis(),
    };
    let _ = item_tx.send(item);
}

async fn summarize_thinking_text(
    provider: Option<&Arc<dyn ChatProvider>>,
    options: &ThinkingSummaryOptions,
    raw_thinking: &str,
    cancel: &CancellationToken,
) -> String {
    let Some(provider) = provider else {
        return fallback_thinking_summary(raw_thinking);
    };
    let excerpt = truncate_chars(raw_thinking, 1200);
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
        max_tokens: Some(64),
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
        Ok(Ok(text)) => clean_summary_line(&text)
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

fn clean_summary_line(raw: &str) -> Option<String> {
    let first_line = raw
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    let stripped = first_line
        .trim_matches(|ch: char| matches!(ch, '"' | '\'' | '「' | '」' | '“' | '”' | '。' | '.'))
        .trim();
    if stripped.is_empty() {
        return None;
    }
    Some(truncate_chars(stripped, 28))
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
}
