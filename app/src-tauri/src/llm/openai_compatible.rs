//! OpenAI 兼容协议实现：`base_url` + `api_key` + `model`，SSE 流式解析。

use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use futures_util::StreamExt;
use futures_util::stream;
use reqwest_eventsource::retry::Never;
use reqwest_eventsource::{Event, EventSource};
use serde_json::json;

use crate::error::{AppError, AppResult};
use crate::store::models::{ChatRole, ModelConfigHeader};

use super::provider::{
    ChatEventStream, ChatMessage, ChatProvider, ChatRequest, ProviderEvent, ProviderToolCall,
};

pub const PROVIDER_ID: &str = "openai-compatible";
const RESPONSE_BODY_PREVIEW_CHARS: usize = 200;

pub struct OpenAiCompatibleProvider {
    client: reqwest::Client,
    base_url: String,
    api_key: String,
    custom_headers: Vec<ModelConfigHeader>,
}

impl OpenAiCompatibleProvider {
    pub fn new(base_url: impl Into<String>, api_key: impl Into<String>) -> AppResult<Self> {
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(20))
            .build()
            .map_err(|err| AppError::Llm(format!("初始化 HTTP 客户端失败: {err}")))?;
        Ok(Self {
            client,
            base_url: base_url.into(),
            api_key: api_key.into(),
            custom_headers: Vec::new(),
        })
    }

    pub fn with_custom_headers(mut self, headers: Vec<ModelConfigHeader>) -> Self {
        self.custom_headers = headers;
        self
    }

    /// 兼容 `base_url` 末尾有无斜杠两种写法。
    fn chat_completions_url(&self) -> String {
        format!("{}/chat/completions", self.base_url.trim_end_matches('/'))
    }

    fn build_body(&self, request: &ChatRequest) -> serde_json::Value {
        let mut body = json!({
            "model": request.model,
            "messages": build_wire_messages(&request.messages),
            "temperature": request.temperature,
            "stream": request.stream,
        });
        if let Some(max_tokens) = request.max_tokens {
            body["max_tokens"] = json!(max_tokens);
        }
        if let Some(tools) = &request.tools
            && !tools.is_empty()
        {
            body["tools"] = json!(
                tools
                    .iter()
                    .map(|tool| json!({
                        "type": "function",
                        "function": {
                            "name": tool.name,
                            "description": tool.description,
                            "parameters": tool.parameters,
                        },
                    }))
                    .collect::<Vec<_>>()
            );
        }
        if let Some(tool_choice) = &request.tool_choice {
            body["tool_choice"] = json!(tool_choice);
        }
        let body_map = body
            .as_object_mut()
            .expect("chat/completions 请求体必须是对象");
        // 用户额外参数先写入；保留键在保存时已拒绝，这里再防御一次。
        for (key, value) in &request.extra_params {
            if !super::extra_params::is_reserved_body_key(key) {
                body_map.insert(key.clone(), value.clone());
            }
        }
        // 最后按厂商方言写思考参数，避免被额外参数覆盖。
        if let Some(reasoning) = &request.reasoning {
            reasoning.apply_to_body(body_map);
        }
        body
    }
}

/// 把消息序列化成 OpenAI 线格式，`None` 字段一律不输出。
fn build_wire_messages(messages: &[ChatMessage]) -> Vec<serde_json::Value> {
    messages.iter().map(build_wire_message).collect()
}

fn build_wire_message(message: &ChatMessage) -> serde_json::Value {
    let mut wire = serde_json::Map::new();
    wire.insert("role".into(), json!(message.role.as_str()));
    // 有媒体时 content 升级为多模态数组：文本在前，图片/视频依次跟在后面。
    if !message.media.is_empty() {
        let mut parts: Vec<serde_json::Value> = Vec::new();
        if let Some(content) = &message.content
            && !content.is_empty()
        {
            parts.push(json!({ "type": "text", "text": content }));
        }
        for media in &message.media {
            let data_url = format!("data:{};base64,{}", media.mime_type, media.data_base64);
            if media.kind == "image" {
                parts.push(json!({ "type": "image_url", "image_url": { "url": data_url } }));
            } else {
                // 视频沿用同一形态；网关不支持时由发送前的能力校验拦住。
                parts.push(json!({ "type": "video_url", "video_url": { "url": data_url } }));
            }
        }
        wire.insert("content".into(), serde_json::Value::Array(parts));
    } else {
        match &message.content {
            Some(content) => {
                wire.insert("content".into(), json!(content));
            }
            None if message.role == ChatRole::Assistant => {
                // 部分服务端要求 assistant 消息必须有 content 字段，仅调工具时显式 null。
                wire.insert("content".into(), serde_json::Value::Null);
            }
            None => {}
        }
    }
    if let Some(tool_calls) = &message.tool_calls
        && !tool_calls.is_empty()
    {
        wire.insert(
            "tool_calls".into(),
            json!(
                tool_calls
                    .iter()
                    .map(|call| json!({
                        "id": call.id,
                        "type": "function",
                        "function": {
                            "name": call.name,
                            "arguments": call.arguments,
                        },
                    }))
                    .collect::<Vec<_>>()
            ),
        );
    }
    if let Some(tool_call_id) = &message.tool_call_id {
        wire.insert("tool_call_id".into(), json!(tool_call_id));
    }
    serde_json::Value::Object(wire)
}

/// 一条 SSE 里的工具调用分片；只有首片带 `id`，`name` 与 `arguments` 可能被拆开。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ToolCallFragment {
    pub index: usize,
    pub id: Option<String>,
    pub name: Option<String>,
    pub arguments_fragment: Option<String>,
}

/// 单条 SSE `data` 的解析结果。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct StreamChunk {
    text_delta: Option<String>,
    reasoning_delta: Option<String>,
    tool_call_fragments: Vec<ToolCallFragment>,
    finish_reason: Option<String>,
}

/// 按 `index` 累积工具调用分片，流结束后产出完整调用。
#[derive(Debug, Default)]
pub struct ToolCallAccumulator {
    calls: Vec<AccumulatedToolCall>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct AccumulatedToolCall {
    index: usize,
    id: String,
    name: String,
    arguments: String,
}

impl ToolCallAccumulator {
    pub fn new() -> Self {
        Self::default()
    }

    /// 累积一片工具调用增量，并把该分片原样包装成事件。
    pub fn apply_fragment(&mut self, fragment: ToolCallFragment) -> ProviderEvent {
        let slot = match self
            .calls
            .iter_mut()
            .find(|call| call.index == fragment.index)
        {
            Some(slot) => slot,
            None => {
                self.calls.push(AccumulatedToolCall {
                    index: fragment.index,
                    ..AccumulatedToolCall::default()
                });
                self.calls.last_mut().expect("刚插入的调用必然存在")
            }
        };
        if let Some(id) = fragment.id.as_ref().filter(|id| !id.is_empty()) {
            slot.id = id.clone();
        }
        if let Some(name) = &fragment.name {
            slot.name.push_str(name);
        }
        if let Some(arguments) = &fragment.arguments_fragment {
            slot.arguments.push_str(arguments);
        }
        ProviderEvent::ToolCallDelta {
            index: fragment.index,
            id: fragment.id,
            name: fragment.name,
            arguments_fragment: fragment.arguments_fragment,
        }
    }

    /// 流结束后按 `index` 顺序输出完整调用；缺少 `id` 时补一个稳定占位。
    pub fn into_tool_calls(mut self) -> Vec<ProviderToolCall> {
        self.calls.sort_by_key(|call| call.index);
        self.calls
            .into_iter()
            .map(|call| ProviderToolCall {
                id: if call.id.is_empty() {
                    format!("call_{}", call.index)
                } else {
                    call.id
                },
                name: call.name,
                arguments: call.arguments,
            })
            .collect()
    }
}

/// 从 `delta` 中提取思考增量。
///
/// 覆盖：DeepSeek/OpenRouter 的 `reasoning_content`、部分网关的 `reasoning`、
/// Anthropic 兼容网关的 `thinking`（字符串或 `{ text }`）。
fn extract_reasoning_delta(delta: Option<&serde_json::Value>) -> Option<String> {
    let delta = delta?;
    for pointer in ["/reasoning_content", "/reasoning", "/thinking"] {
        let Some(value) = delta.pointer(pointer) else {
            continue;
        };
        let text = value
            .as_str()
            .or_else(|| value.pointer("/text").and_then(|text| text.as_str()));
        if let Some(text) = text.filter(|text| !text.is_empty()) {
            return Some(text.to_string());
        }
    }
    None
}

/// 解析一条 SSE `data`；非 JSON（心跳等）返回 `None`。
fn parse_stream_chunk(data: &str) -> Option<StreamChunk> {
    let value: serde_json::Value = serde_json::from_str(data).ok()?;
    if let Some(choice) = value.pointer("/choices/0") {
        let mut chunk = StreamChunk {
            text_delta: choice
                .pointer("/delta/content")
                .and_then(|content| content.as_str())
                .map(str::to_string),
            reasoning_delta: extract_reasoning_delta(choice.pointer("/delta")),
            finish_reason: choice
                .pointer("/finish_reason")
                .and_then(|reason| reason.as_str())
                .map(str::to_string),
            ..StreamChunk::default()
        };
        if let Some(tool_calls) = choice
            .pointer("/delta/tool_calls")
            .and_then(|calls| calls.as_array())
        {
            for call in tool_calls {
                chunk.tool_call_fragments.push(ToolCallFragment {
                    index: call
                        .pointer("/index")
                        .and_then(|index| index.as_u64())
                        .unwrap_or(0) as usize,
                    id: call
                        .pointer("/id")
                        .and_then(|id| id.as_str())
                        .map(str::to_string),
                    name: call
                        .pointer("/function/name")
                        .and_then(|name| name.as_str())
                        .map(str::to_string),
                    arguments_fragment: call
                        .pointer("/function/arguments")
                        .and_then(|arguments| arguments.as_str())
                        .map(str::to_string),
                });
            }
        }
        return Some(chunk);
    }

    // Gemini 原生 SSE：candidates[].content.parts[]，thought=true 的 part 属于思考内容。
    let parts = value
        .pointer("/candidates/0/content/parts")?
        .as_array()?;
    let mut text = String::new();
    let mut reasoning = String::new();
    for part in parts {
        let Some(segment) = part.get("text").and_then(|text| text.as_str()) else {
            continue;
        };
        if part
            .get("thought")
            .and_then(|thought| thought.as_bool())
            .unwrap_or(false)
        {
            reasoning.push_str(segment);
        } else {
            text.push_str(segment);
        }
    }
    Some(StreamChunk {
        text_delta: (!text.is_empty()).then_some(text),
        reasoning_delta: (!reasoning.is_empty()).then_some(reasoning),
        finish_reason: value
            .pointer("/candidates/0/finishReason")
            .and_then(|reason| reason.as_str())
            .map(str::to_string),
        ..StreamChunk::default()
    })
}

/// 流式读取过程中的可变状态：待发事件队列 + 分片累积器。
struct StreamRuntime {
    event_source: EventSource,
    accumulator: ToolCallAccumulator,
    pending: VecDeque<ProviderEvent>,
    finish_reason: Option<String>,
    completed_emitted: bool,
}

/// 结束前产出且仅产出一次 `Completed`。
fn complete_stream(
    mut runtime: StreamRuntime,
) -> AppResult<Option<(ProviderEvent, StreamRuntime)>> {
    if runtime.completed_emitted {
        return Ok(None);
    }
    runtime.completed_emitted = true;
    let finish_reason = runtime.finish_reason.take();
    Ok(Some((ProviderEvent::Completed { finish_reason }, runtime)))
}

impl ChatProvider for OpenAiCompatibleProvider {
    fn provider_id(&self) -> &'static str {
        PROVIDER_ID
    }

    fn send_stream(
        &self,
        request: ChatRequest,
    ) -> Pin<Box<dyn Future<Output = AppResult<ChatEventStream>> + Send + '_>> {
        Box::pin(async move {
            let url = self.chat_completions_url();
            let builder = super::apply_custom_headers(
                self.client.post(url.clone()).bearer_auth(&self.api_key),
                &self.custom_headers,
            )
            .json(&self.build_body(&request));
            let mut event_source = EventSource::new(builder).map_err(|err| {
                tracing::error!(url = %url, error = %err, "创建模型流式请求失败");
                AppError::Llm(friendly_model_error(&url, &err.to_string()))
            })?;
            // 关闭自动重连：失败即上报，由前端决定是否重试。
            event_source.set_retry_policy(Box::new(Never));

            let stream_url = std::sync::Arc::new(url);
            let stream: ChatEventStream = Box::pin(stream::try_unfold(
                StreamRuntime {
                    event_source,
                    accumulator: ToolCallAccumulator::new(),
                    pending: VecDeque::new(),
                    finish_reason: None,
                    completed_emitted: false,
                },
                move |mut runtime| {
                    let stream_url = std::sync::Arc::clone(&stream_url);
                    async move {
                        loop {
                            if let Some(event) = runtime.pending.pop_front() {
                                return Ok(Some((event, runtime)));
                            }
                            match runtime.event_source.next().await {
                                Some(Ok(Event::Open)) => continue,
                                Some(Ok(Event::Message(message))) => {
                                    if message.data.trim() == "[DONE]" {
                                        runtime.event_source.close();
                                        return complete_stream(runtime);
                                    }
                                    if let Some(chunk) = parse_stream_chunk(&message.data) {
                                        if let Some(reasoning) =
                                            chunk.reasoning_delta.filter(|text| !text.is_empty())
                                        {
                                            runtime
                                                .pending
                                                .push_back(ProviderEvent::ReasoningDelta(reasoning));
                                        }
                                        if let Some(text) =
                                            chunk.text_delta.filter(|text| !text.is_empty())
                                        {
                                            runtime
                                                .pending
                                                .push_back(ProviderEvent::TextDelta(text));
                                        }
                                        for fragment in chunk.tool_call_fragments {
                                            let event =
                                                runtime.accumulator.apply_fragment(fragment);
                                            runtime.pending.push_back(event);
                                        }
                                        if let Some(reason) = chunk.finish_reason {
                                            runtime.finish_reason = Some(reason);
                                        }
                                    }
                                }
                                Some(Err(reqwest_eventsource::Error::InvalidStatusCode(
                                    status,
                                    response,
                                ))) => {
                                    let body = response.text().await.unwrap_or_default();
                                    let detail = format!(
                                        "HTTP {}: {}",
                                        status.as_u16(),
                                        truncate_text(&body, RESPONSE_BODY_PREVIEW_CHARS)
                                    );
                                    tracing::error!(url = %stream_url, error = %detail, "模型服务返回错误状态");
                                    return Err(AppError::Llm(friendly_model_error(
                                        &stream_url, &detail,
                                    )));
                                }
                                Some(Err(reqwest_eventsource::Error::InvalidContentType(
                                    content_type,
                                    response,
                                ))) => {
                                    let body = response.text().await.unwrap_or_default();
                                    return Err(AppError::Llm(format!(
                                        "响应不是事件流（{}）: {}",
                                        content_type.to_str().unwrap_or("unknown"),
                                        truncate_text(&body, RESPONSE_BODY_PREVIEW_CHARS)
                                    )));
                                }
                                Some(Err(err)) => {
                                    let detail = err.to_string();
                                    tracing::error!(url = %stream_url, error = %detail, "模型流式请求失败");
                                    return Err(AppError::Llm(friendly_model_error(
                                        &stream_url, &detail,
                                    )));
                                }
                                None => return complete_stream(runtime),
                            }
                        }
                    }
                },
            ));
            Ok(stream)
        })
    }

    fn send_once(
        &self,
        request: ChatRequest,
    ) -> Pin<Box<dyn Future<Output = AppResult<String>> + Send + '_>> {
        Box::pin(async move {
            let url = self.chat_completions_url();
            let response = super::apply_custom_headers(
                self.client.post(url.clone()).bearer_auth(&self.api_key),
                &self.custom_headers,
            )
            .json(&self.build_body(&request))
            .send()
            .await
                .map_err(|err| {
                    tracing::error!(url = %url, error = %err, "模型请求失败");
                    AppError::Llm(friendly_model_error(&url, &err.to_string()))
                })?;
            let status = response.status();
            let body = response
                .text()
                .await
                .map_err(|err| AppError::Llm(format!("读取响应失败: {err}")))?;
            if !status.is_success() {
                let detail = format!(
                    "HTTP {}: {}",
                    status.as_u16(),
                    truncate_text(&body, RESPONSE_BODY_PREVIEW_CHARS)
                );
                tracing::error!(url = %url, error = %detail, "模型服务返回错误状态");
                return Err(AppError::Llm(friendly_model_error(&url, &detail)));
            }
            Ok(body)
        })
    }
}

/// 把底层连接/HTTP 错误映射成用户可读的中文提示；原始细节由调用方写入日志。
pub(crate) fn friendly_model_error(url: &str, detail: &str) -> String {
    let host = host_from_url(url);
    let lower = detail.to_lowercase();
    if [
        "error sending request",
        "connection",
        "timed out",
        "dns",
        "connect",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
    {
        return format!("无法连接模型服务（{host}），请检查网络或模型服务是否可用后重试。");
    }
    if lower.contains("401") || lower.contains("unauthorized") {
        return "模型服务鉴权失败，请检查 API Key 是否正确。".to_string();
    }
    if lower.contains("403") {
        return "模型服务拒绝了请求，请检查 API Key 权限。".to_string();
    }
    if lower.contains("404") {
        return format!("模型接口地址不存在（{host}），请检查 Base URL 是否正确。");
    }
    if lower.contains("429") {
        return "模型服务请求过于频繁，请稍后重试。".to_string();
    }
    format!("模型服务请求失败：{detail}")
}

/// 从 URL 中截取 `host[:port]`；解析不出时退回完整 URL。
fn host_from_url(url: &str) -> String {
    let without_scheme = url.split_once("://").map(|(_, rest)| rest).unwrap_or(url);
    let host = without_scheme
        .split('/')
        .next()
        .unwrap_or(without_scheme)
        .trim();
    if host.is_empty() {
        url.to_string()
    } else {
        host.to_string()
    }
}

fn truncate_text(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    trimmed.chars().take(max_chars).collect::<String>() + "…"
}

/// 供其他 provider 复用的响应体截断预览。
pub(crate) fn truncate_body_preview(text: &str) -> String {
    truncate_text(text, RESPONSE_BODY_PREVIEW_CHARS)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::provider::ToolSpec;

    fn user_message(content: &str) -> ChatMessage {
        ChatMessage {
            role: ChatRole::User,
            content: Some(content.to_string()),
            media: Vec::new(),
            tool_calls: None,
            tool_call_id: None,
        }
    }

    #[test]
    fn chat_url_tolerates_trailing_slash() {
        let provider = OpenAiCompatibleProvider::new("https://api.example.com/v1/", "key").unwrap();
        assert_eq!(
            provider.chat_completions_url(),
            "https://api.example.com/v1/chat/completions"
        );
        let provider = OpenAiCompatibleProvider::new("https://api.example.com/v1", "key").unwrap();
        assert_eq!(
            provider.chat_completions_url(),
            "https://api.example.com/v1/chat/completions"
        );
    }

    #[test]
    fn parse_stream_chunk_reads_text_delta_and_finish_reason() {
        let chunk = parse_stream_chunk(
            r#"{"choices":[{"delta":{"content":"你好"},"finish_reason":null}]}"#,
        )
        .expect("应解析成功");
        assert_eq!(chunk.text_delta, Some("你好".to_string()));
        assert!(chunk.tool_call_fragments.is_empty());
        assert_eq!(chunk.finish_reason, None);

        let chunk = parse_stream_chunk(r#"{"choices":[{"delta":{},"finish_reason":"stop"}]}"#)
            .expect("应解析成功");
        assert_eq!(chunk.text_delta, None);
        assert_eq!(chunk.finish_reason.as_deref(), Some("stop"));

        assert!(parse_stream_chunk("not-json").is_none());
        assert!(parse_stream_chunk(r#"{"choices":[{"delta":{}}]}"#).is_some());
    }

    #[test]
    fn parse_stream_chunk_separates_reasoning_from_content() {
        // DeepSeek：思考增量在 reasoning_content，正文仍在 content。
        let chunk = parse_stream_chunk(
            r#"{"choices":[{"delta":{"reasoning_content":"先想一下","content":"答案"}}]}"#,
        )
        .expect("应解析成功");
        assert_eq!(chunk.reasoning_delta.as_deref(), Some("先想一下"));
        assert_eq!(chunk.text_delta.as_deref(), Some("答案"));

        // Anthropic 兼容网关：thinking 可能是字符串，也可能是 { text }。
        let chunk = parse_stream_chunk(
            r#"{"choices":[{"delta":{"thinking":"推理中"}}]}"#,
        )
        .expect("应解析成功");
        assert_eq!(chunk.reasoning_delta.as_deref(), Some("推理中"));
        let chunk = parse_stream_chunk(
            r#"{"choices":[{"delta":{"thinking":{"type":"thinking_delta","text":"继续推理"}}}]}"#,
        )
        .expect("应解析成功");
        assert_eq!(chunk.reasoning_delta.as_deref(), Some("继续推理"));

        // 没有思考字段时不产生空的思考增量。
        let chunk = parse_stream_chunk(r#"{"choices":[{"delta":{"content":"正文"}}]}"#)
            .expect("应解析成功");
        assert_eq!(chunk.reasoning_delta, None);
    }

    #[test]
    fn parse_stream_chunk_reads_gemini_native_thought_parts() {
        let chunk = parse_stream_chunk(
            r#"{"candidates":[{"content":{"parts":[{"text":"思考片段","thought":true},{"text":"正文片段"}]},"finishReason":"STOP"}]}"#,
        )
        .expect("应解析成功");
        assert_eq!(chunk.reasoning_delta.as_deref(), Some("思考片段"));
        assert_eq!(chunk.text_delta.as_deref(), Some("正文片段"));
        assert_eq!(chunk.finish_reason.as_deref(), Some("STOP"));
    }

    #[test]
    fn tool_call_accumulator_merges_fragments_in_index_order() {
        let mut accumulator = ToolCallAccumulator::new();
        let first = parse_stream_chunk(
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"echo","arguments":"{\"te"}},{"index":1,"id":"call_b","type":"function","function":{"name":"echo","arguments":"{}"}}]},"finish_reason":null}]}"#,
        )
        .expect("应解析成功");
        assert_eq!(first.tool_call_fragments.len(), 2);
        let events = first
            .tool_call_fragments
            .into_iter()
            .map(|fragment| accumulator.apply_fragment(fragment))
            .collect::<Vec<_>>();
        assert_eq!(
            events[0],
            ProviderEvent::ToolCallDelta {
                index: 0,
                id: Some("call_a".to_string()),
                name: Some("echo".to_string()),
                arguments_fragment: Some("{\"te".to_string()),
            }
        );

        let second = parse_stream_chunk(
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"_tool","arguments":"xt\":\"hi\"}"}}]},"finish_reason":"tool_calls"}]}"#,
        )
        .expect("应解析成功");
        let events = second
            .tool_call_fragments
            .into_iter()
            .map(|fragment| accumulator.apply_fragment(fragment))
            .collect::<Vec<_>>();
        // 后续分片不再携带 id。
        assert_eq!(
            events[0],
            ProviderEvent::ToolCallDelta {
                index: 0,
                id: None,
                name: Some("_tool".to_string()),
                arguments_fragment: Some("xt\":\"hi\"}".to_string()),
            }
        );

        let calls = accumulator.into_tool_calls();
        assert_eq!(calls.len(), 2);
        assert_eq!(
            calls[0],
            ProviderToolCall {
                id: "call_a".to_string(),
                name: "echo_tool".to_string(),
                arguments: "{\"text\":\"hi\"}".to_string(),
            }
        );
        assert_eq!(
            calls[1],
            ProviderToolCall {
                id: "call_b".to_string(),
                name: "echo".to_string(),
                arguments: "{}".to_string(),
            }
        );
    }

    #[test]
    fn tool_call_accumulator_keeps_order_by_index() {
        let mut accumulator = ToolCallAccumulator::new();
        for (index, id) in [(1usize, "call_b"), (0, "call_a")] {
            accumulator.apply_fragment(ToolCallFragment {
                index,
                id: Some(id.to_string()),
                name: Some("echo".to_string()),
                arguments_fragment: Some("{}".to_string()),
            });
        }
        let calls = accumulator.into_tool_calls();
        assert_eq!(calls[0].id, "call_a");
        assert_eq!(calls[1].id, "call_b");
    }

    #[test]
    fn build_body_serializes_plain_messages_unchanged() {
        let provider = OpenAiCompatibleProvider::new("https://api.example.com/v1", "key").unwrap();
        let request = ChatRequest {
            model: "deepseek-chat".to_string(),
            messages: vec![
                ChatMessage {
                    role: ChatRole::System,
                    content: Some("系统提示".to_string()),
                    media: Vec::new(),
                    tool_calls: None,
                    tool_call_id: None,
                },
                user_message("你好"),
            ],
            temperature: 0.7,
            max_tokens: Some(64),
            stream: true,
            tools: None,
            tool_choice: None,
            reasoning: None,
            extra_params: Default::default(),
        };
        let body = provider.build_body(&request);
        assert_eq!(
            body["messages"],
            json!([
                {"role": "system", "content": "系统提示"},
                {"role": "user", "content": "你好"},
            ])
        );
        assert!(body.get("tools").is_none());
        assert!(body.get("tool_choice").is_none());
        assert_eq!(body["max_tokens"], 64);
    }

    #[test]
    fn build_body_applies_extra_params_without_overriding_builtins() {
        use crate::llm::reasoning::{ReasoningDialect, ReasoningParams};

        let provider = OpenAiCompatibleProvider::new("https://api.example.com/v1", "key").unwrap();
        let mut extra_params = serde_json::Map::new();
        extra_params.insert("custom_field".into(), json!("custom"));
        // 防御旧数据：即使存了保留键也不能覆盖请求骨架。
        extra_params.insert("stream".into(), json!(false));
        let request = ChatRequest {
            model: "deepseek-chat".to_string(),
            messages: vec![user_message("你好")],
            temperature: 0.7,
            max_tokens: Some(64),
            stream: true,
            tools: None,
            tool_choice: None,
            reasoning: Some(ReasoningParams {
                dialect: ReasoningDialect::Openai,
                effort: "medium".into(),
                budget_tokens: None,
                custom_param_name: None,
            }),
            extra_params,
        };
        let body = provider.build_body(&request);
        assert_eq!(body["custom_field"], "custom");
        assert_eq!(body["stream"], true);
        assert_eq!(body["reasoning_effort"], "medium");
    }

    #[test]
    fn build_body_serializes_tool_protocol_and_tools() {
        let provider = OpenAiCompatibleProvider::new("https://api.example.com/v1", "key").unwrap();
        let parameters = json!({
            "type": "object",
            "properties": { "text": { "type": "string" } },
            "required": ["text"],
        });
        let request = ChatRequest {
            model: "deepseek-chat".to_string(),
            messages: vec![
                ChatMessage {
                    role: ChatRole::System,
                    content: Some("系统提示".to_string()),
                    media: Vec::new(),
                    tool_calls: None,
                    tool_call_id: None,
                },
                user_message("回显 hi"),
                ChatMessage {
                    role: ChatRole::Assistant,
                    content: None,
                    media: Vec::new(),
                    tool_calls: Some(vec![ProviderToolCall {
                        id: "call_a".to_string(),
                        name: "echo".to_string(),
                        arguments: "{\"text\":\"hi\"}".to_string(),
                    }]),
                    tool_call_id: None,
                },
                ChatMessage {
                    role: ChatRole::Tool,
                    content: Some("hi".to_string()),
                    media: Vec::new(),
                    tool_calls: None,
                    tool_call_id: Some("call_a".to_string()),
                },
            ],
            temperature: 0.2,
            max_tokens: None,
            stream: true,
            tools: Some(vec![ToolSpec {
                name: "echo".to_string(),
                description: "回显文本".to_string(),
                parameters: parameters.clone(),
            }]),
            tool_choice: Some("auto".to_string()),
            reasoning: None,
            extra_params: Default::default(),
        };
        let body = provider.build_body(&request);
        let messages = body["messages"].as_array().expect("messages 应为数组");

        // assistant 仅调工具：content 显式 null，tool_calls 为 OpenAI 线格式。
        assert_eq!(
            messages[2],
            json!({
                "role": "assistant",
                "content": null,
                "tool_calls": [{
                    "id": "call_a",
                    "type": "function",
                    "function": {
                        "name": "echo",
                        "arguments": "{\"text\":\"hi\"}",
                    },
                }],
            })
        );
        // tool 消息带 tool_call_id。
        assert_eq!(
            messages[3],
            json!({
                "role": "tool",
                "content": "hi",
                "tool_call_id": "call_a",
            })
        );
        // 普通消息不输出 None 字段。
        assert!(messages[0].get("tool_calls").is_none());
        assert!(messages[0].get("tool_call_id").is_none());
        assert!(messages[1].get("tool_calls").is_none());
        assert!(messages[1].get("tool_call_id").is_none());
        assert!(body.get("max_tokens").is_none());

        assert_eq!(
            body["tools"],
            json!([{
                "type": "function",
                "function": {
                    "name": "echo",
                    "description": "回显文本",
                    "parameters": parameters,
                },
            }])
        );
        assert_eq!(body["tool_choice"], "auto");
    }

    #[test]
    fn friendly_model_error_maps_common_failures_to_chinese() {
        let url = "http://127.0.0.1:18080/v1/chat/completions";
        let connection = friendly_model_error(url, "error sending request for url (...)");
        assert!(connection.contains("无法连接模型服务"));
        assert!(connection.contains("127.0.0.1:18080"));
        assert!(!connection.contains("error sending request"));

        assert!(friendly_model_error(url, "HTTP 401: Unauthorized").contains("鉴权失败"));
        assert!(friendly_model_error(url, "HTTP 403: Forbidden").contains("拒绝"));
        let not_found = friendly_model_error(url, "HTTP 404: not found");
        assert!(not_found.contains("模型接口地址不存在"));
        assert!(not_found.contains("127.0.0.1:18080"));
        assert!(friendly_model_error(url, "HTTP 429: too many requests").contains("过于频繁"));
        assert!(
            friendly_model_error(url, "HTTP 500: internal").starts_with("模型服务请求失败")
        );
    }

    #[test]
    fn truncate_text_is_char_safe() {
        let text = "字".repeat(300);
        let truncated = truncate_text(&text, 200);
        assert_eq!(truncated.chars().count(), 201);
        assert!(truncated.ends_with('…'));
        assert_eq!(truncate_text(" 短 ", 200), "短");
    }

    #[test]
    fn image_media_turns_content_into_multimodal_parts() {
        let message = ChatMessage {
            role: ChatRole::User,
            content: Some("看图".into()),
            media: vec![super::super::provider::ChatMessageMedia {
                kind: "image".into(),
                mime_type: "image/png".into(),
                data_base64: "AAAA".into(),
            }],
            tool_calls: None,
            tool_call_id: None,
        };
        let wire = build_wire_message(&message);
        let parts = wire["content"].as_array().expect("content 应为数组");
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0]["type"], "text");
        assert_eq!(parts[0]["text"], "看图");
        assert_eq!(parts[1]["type"], "image_url");
        assert_eq!(
            parts[1]["image_url"]["url"],
            "data:image/png;base64,AAAA"
        );
    }

    #[test]
    fn video_media_uses_video_url_part() {
        let message = ChatMessage {
            role: ChatRole::User,
            content: None,
            media: vec![super::super::provider::ChatMessageMedia {
                kind: "video".into(),
                mime_type: "video/mp4".into(),
                data_base64: "BBBB".into(),
            }],
            tool_calls: None,
            tool_call_id: None,
        };
        let wire = build_wire_message(&message);
        let parts = wire["content"].as_array().expect("content 应为数组");
        // 没有文本时不产生空 text part。
        assert_eq!(parts.len(), 1);
        assert_eq!(parts[0]["type"], "video_url");
    }

    #[test]
    fn plain_message_keeps_string_content() {
        let message = ChatMessage {
            role: ChatRole::User,
            content: Some("纯文本".into()),
            media: Vec::new(),
            tool_calls: None,
            tool_call_id: None,
        };
        let wire = build_wire_message(&message);
        assert_eq!(wire["content"], "纯文本", "无媒体时保持字符串，兼容旧网关");
    }
}
