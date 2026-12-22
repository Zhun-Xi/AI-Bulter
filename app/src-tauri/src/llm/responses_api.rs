//! OpenAI Responses 协议实现：`POST {base_url}/responses`，SSE 事件流解析。
//!
//! 与 chat/completions 的主要差异：
//! - 消息放在 `input` 数组而非 `messages`，角色用 `role` 字段；
//! - 工具调用与结果以扁平 item 表示（`function_call` / `function_call_output`）；
//! - 流事件是带 `type` 的命名事件，文本增量在 `response.output_text.delta`。
//!
//! 本模块只做协议转换，不参与上下文预算与压缩——那些由上层按 `ChatRequest` 处理。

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

use super::openai_compatible::{ToolCallAccumulator, friendly_model_error, truncate_body_preview};
use super::provider::{
    ChatEventStream, ChatMessage, ChatProvider, ChatRequest, ProviderEvent,
};

pub const PROVIDER_ID: &str = "openai-responses";

pub struct ResponsesProvider {
    client: reqwest::Client,
    base_url: String,
    api_key: String,
    custom_headers: Vec<ModelConfigHeader>,
}

impl ResponsesProvider {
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

    fn responses_url(&self) -> String {
        format!("{}/responses", self.base_url.trim_end_matches('/'))
    }

    fn build_body(&self, request: &ChatRequest) -> serde_json::Value {
        let mut body = json!({
            "model": request.model,
            "input": build_responses_input(&request.messages),
            "stream": request.stream,
        });
        // 只有显式带上温度时才写，兼容不支持该字段的推理模型。
        if request.temperature > 0.0 {
            body["temperature"] = json!(request.temperature);
        }
        if let Some(max_tokens) = request.max_tokens {
            body["max_output_tokens"] = json!(max_tokens);
        }
        if let Some(tools) = &request.tools
            && !tools.is_empty()
        {
            // Responses 的工具是扁平结构，没有 function 包装层。
            body["tools"] = json!(
                tools
                    .iter()
                    .map(|tool| json!({
                        "type": "function",
                        "name": tool.name,
                        "description": tool.description,
                        "parameters": tool.parameters,
                    }))
                    .collect::<Vec<_>>()
            );
        }
        if let Some(tool_choice) = &request.tool_choice {
            body["tool_choice"] = json!(tool_choice);
        }
        let body_map = body
            .as_object_mut()
            .expect("responses 请求体必须是对象");
        for (key, value) in &request.extra_params {
            if !super::extra_params::is_reserved_body_key(key) {
                body_map.insert(key.clone(), value.clone());
            }
        }
        // 思考参数：Responses 用 reasoning.effort 表达；档位原样透传，
        // 服务端能否接受由模型设置里勾选的档位保证，这里不代做收敛。
        if let Some(reasoning) = &request.reasoning {
            let effort = reasoning.effort_id();
            if !matches!(effort, "" | "off" | "none") {
                body_map.insert("reasoning".into(), json!({ "effort": effort }));
            }
        }
        body
    }
}

/// 把内部消息序列转成 Responses 的 `input` 扁平数组。
fn build_responses_input(messages: &[ChatMessage]) -> Vec<serde_json::Value> {
    let mut items: Vec<serde_json::Value> = Vec::new();
    for message in messages {
        // 工具结果在 Responses 里是独立的 item，没有 role。
        if message.role == ChatRole::Tool {
            if let Some(call_id) = &message.tool_call_id {
                items.push(json!({
                    "type": "function_call_output",
                    "call_id": call_id,
                    "output": message.content.clone().unwrap_or_default(),
                }));
            }
            continue;
        }
        // 有媒体时 content 变成多模态 parts：文本在前，图片/视频依次跟在后面。
        if !message.media.is_empty() {
            let mut parts: Vec<serde_json::Value> = Vec::new();
            if let Some(content) = &message.content
                && !content.is_empty()
            {
                parts.push(json!({ "type": text_part_type(message.role), "text": content }));
            }
            for media in &message.media {
                let data_url = format!("data:{};base64,{}", media.mime_type, media.data_base64);
                if media.kind == "image" {
                    parts.push(json!({ "type": "input_image", "image_url": data_url }));
                } else {
                    parts.push(json!({ "type": "input_video", "video_url": data_url }));
                }
            }
            items.push(json!({
                "type": "message",
                "role": message.role.as_str(),
                "content": parts,
            }));
        } else if let Some(content) = &message.content
            && !content.is_empty()
        {
            items.push(json!({
                "type": "message",
                "role": message.role.as_str(),
                "content": [{ "type": text_part_type(message.role), "text": content }],
            }));
        }
        // 助手发起的工具调用作为独立 item 输出，供服务端识别调用链。
        if let Some(tool_calls) = &message.tool_calls {
            for call in tool_calls {
                items.push(json!({
                    "type": "function_call",
                    "call_id": call.id,
                    "name": call.name,
                    "arguments": call.arguments,
                }));
            }
        }
    }
    items
}

/// 助手消息用 `output_text`，其余角色用 `input_text`。
fn text_part_type(role: ChatRole) -> &'static str {
    match role {
        ChatRole::Assistant => "output_text",
        _ => "input_text",
    }
}

/// 单条 SSE 事件的解析结果。
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct ResponsesChunk {
    pub text_delta: Option<String>,
    pub reasoning_delta: Option<String>,
    pub tool_call_fragments: Vec<super::openai_compatible::ToolCallFragment>,
    pub completed: bool,
    pub failed: Option<String>,
}

/// 解析一条 Responses SSE `data`；非 JSON 或未知事件返回 `None`。
pub(crate) fn parse_responses_event(data: &str) -> Option<ResponsesChunk> {
    let value: serde_json::Value = serde_json::from_str(data).ok()?;
    let event_type = value.get("type")?.as_str()?;
    let mut chunk = ResponsesChunk::default();
    match event_type {
        "response.output_text.delta" => {
            chunk.text_delta = value
                .get("delta")
                .and_then(|delta| delta.as_str())
                .filter(|text| !text.is_empty())
                .map(str::to_string);
        }
        "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
            chunk.reasoning_delta = value
                .get("delta")
                .and_then(|delta| delta.as_str())
                .filter(|text| !text.is_empty())
                .map(str::to_string);
        }
        "response.output_item.added" => {
            // 工具调用在 added 事件里带 call_id 与函数名。
            let item = value.get("item")?;
            if item.get("type").and_then(|kind| kind.as_str()) == Some("function_call") {
                let index = value
                    .get("output_index")
                    .and_then(|index| index.as_u64())
                    .unwrap_or(0) as usize;
                chunk
                    .tool_call_fragments
                    .push(super::openai_compatible::ToolCallFragment {
                        index,
                        id: item
                            .get("call_id")
                            .or_else(|| item.get("id"))
                            .and_then(|id| id.as_str())
                            .map(str::to_string),
                        name: item
                            .get("name")
                            .and_then(|name| name.as_str())
                            .map(str::to_string),
                        arguments_fragment: item
                            .get("arguments")
                            .and_then(|args| args.as_str())
                            .filter(|args| !args.is_empty())
                            .map(str::to_string),
                    });
            }
        }
        "response.function_call_arguments.delta" => {
            let index = value
                .get("output_index")
                .and_then(|index| index.as_u64())
                .unwrap_or(0) as usize;
            chunk
                .tool_call_fragments
                .push(super::openai_compatible::ToolCallFragment {
                    index,
                    id: None,
                    name: None,
                    arguments_fragment: value
                        .get("delta")
                        .and_then(|delta| delta.as_str())
                        .map(str::to_string),
                });
        }
        "response.completed" => {
            chunk.completed = true;
        }
        "response.failed" | "error" => {
            let message = value
                .pointer("/response/error/message")
                .or_else(|| value.pointer("/error/message"))
                .or_else(|| value.get("message"))
                .and_then(|message| message.as_str())
                .unwrap_or("模型服务返回失败事件");
            chunk.failed = Some(message.to_string());
        }
        _ => return None,
    }
    Some(chunk)
}

struct StreamRuntime {
    event_source: EventSource,
    accumulator: ToolCallAccumulator,
    pending: VecDeque<ProviderEvent>,
    completed_emitted: bool,
}

fn complete_stream(
    mut runtime: StreamRuntime,
) -> AppResult<Option<(ProviderEvent, StreamRuntime)>> {
    if runtime.completed_emitted {
        return Ok(None);
    }
    runtime.completed_emitted = true;
    Ok(Some((
        ProviderEvent::Completed {
            finish_reason: None,
        },
        runtime,
    )))
}

impl ChatProvider for ResponsesProvider {
    fn provider_id(&self) -> &'static str {
        PROVIDER_ID
    }

    fn send_stream(
        &self,
        request: ChatRequest,
    ) -> Pin<Box<dyn Future<Output = AppResult<ChatEventStream>> + Send + '_>> {
        Box::pin(async move {
            let url = self.responses_url();
            let builder = super::apply_custom_headers(
                self.client.post(url.clone()).bearer_auth(&self.api_key),
                &self.custom_headers,
            )
            .json(&self.build_body(&request));
            let mut event_source = EventSource::new(builder).map_err(|err| {
                tracing::error!(url = %url, error = %err, "创建 Responses 流式请求失败");
                AppError::Llm(friendly_model_error(&url, &err.to_string()))
            })?;
            event_source.set_retry_policy(Box::new(Never));

            let stream_url = std::sync::Arc::new(url);
            let stream: ChatEventStream = Box::pin(stream::try_unfold(
                StreamRuntime {
                    event_source,
                    accumulator: ToolCallAccumulator::new(),
                    pending: VecDeque::new(),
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
                                    if let Some(chunk) = parse_responses_event(&message.data) {
                                        if let Some(reasoning) = chunk.reasoning_delta {
                                            runtime.pending.push_back(
                                                ProviderEvent::ReasoningDelta(reasoning),
                                            );
                                        }
                                        if let Some(text) = chunk.text_delta {
                                            runtime
                                                .pending
                                                .push_back(ProviderEvent::TextDelta(text));
                                        }
                                        for fragment in chunk.tool_call_fragments {
                                            let event =
                                                runtime.accumulator.apply_fragment(fragment);
                                            runtime.pending.push_back(event);
                                        }
                                        if let Some(error) = chunk.failed {
                                            tracing::error!(url = %stream_url, error = %error, "Responses 返回失败事件");
                                            return Err(AppError::Llm(friendly_model_error(
                                                &stream_url,
                                                &error,
                                            )));
                                        }
                                        if chunk.completed {
                                            runtime.event_source.close();
                                            return complete_stream(runtime);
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
                                        truncate_body_preview(&body)
                                    );
                                    tracing::error!(url = %stream_url, error = %detail, "Responses 服务返回错误状态");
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
                                        truncate_body_preview(&body)
                                    )));
                                }
                                Some(Err(err)) => {
                                    let detail = err.to_string();
                                    tracing::error!(url = %stream_url, error = %detail, "Responses 流式请求失败");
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
            let url = self.responses_url();
            let response = super::apply_custom_headers(
                self.client.post(url.clone()).bearer_auth(&self.api_key),
                &self.custom_headers,
            )
            .json(&self.build_body(&request))
            .send()
            .await
                .map_err(|err| {
                    tracing::error!(url = %url, error = %err, "Responses 请求失败");
                    AppError::Llm(friendly_model_error(&url, &err.to_string()))
                })?;
            let status = response.status();
            let body = response
                .text()
                .await
                .map_err(|err| AppError::Llm(format!("读取响应失败: {err}")))?;
            if !status.is_success() {
                let detail = format!("HTTP {}: {}", status.as_u16(), truncate_body_preview(&body));
                tracing::error!(url = %url, error = %detail, "Responses 服务返回错误状态");
                return Err(AppError::Llm(friendly_model_error(&url, &detail)));
            }
            Ok(body)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::provider::{ProviderToolCall, ToolSpec};
    use crate::llm::reasoning::{ReasoningDialect, ReasoningParams};
    use serde_json::Value;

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
    fn url_appends_responses_and_tolerates_trailing_slash() {
        let provider = ResponsesProvider::new("https://api.example.com/v1/", "k").unwrap();
        assert_eq!(provider.responses_url(), "https://api.example.com/v1/responses");
        let plain = ResponsesProvider::new("https://api.example.com/v1", "k").unwrap();
        assert_eq!(plain.responses_url(), "https://api.example.com/v1/responses");
    }

    #[test]
    fn body_uses_input_array_and_max_output_tokens() {
        let provider = ResponsesProvider::new("https://api.example.com/v1", "k").unwrap();
        let request = ChatRequest {
            model: "gpt-5".into(),
            messages: vec![user_message("你好")],
            temperature: 0.7,
            max_tokens: Some(256),
            stream: true,
            tools: None,
            tool_choice: None,
            reasoning: None,
            extra_params: serde_json::Map::new(),
        };
        let body = provider.build_body(&request);
        assert_eq!(body["model"], "gpt-5");
        assert!(body.get("messages").is_none(), "不应出现 messages");
        assert_eq!(body["max_output_tokens"], 256);
        assert_eq!(body["input"][0]["role"], "user");
        assert_eq!(body["input"][0]["content"][0]["type"], "input_text");
        assert_eq!(body["input"][0]["content"][0]["text"], "你好");
    }

    #[test]
    fn tool_result_becomes_function_call_output_item() {
        let provider = ResponsesProvider::new("https://api.example.com/v1", "k").unwrap();
        let request = ChatRequest {
            model: "gpt-5".into(),
            messages: vec![
                ChatMessage {
                    role: ChatRole::Assistant,
                    content: None,
                    media: Vec::new(),
                    tool_calls: Some(vec![ProviderToolCall {
                        id: "call_1".into(),
                        name: "echo".into(),
                        arguments: "{\"text\":\"hi\"}".into(),
                    }]),
                    tool_call_id: None,
                },
                ChatMessage {
                    role: ChatRole::Tool,
                    content: Some("结果".into()),
                    media: Vec::new(),
                    tool_calls: None,
                    tool_call_id: Some("call_1".into()),
                },
            ],
            temperature: 0.0,
            max_tokens: None,
            stream: true,
            tools: None,
            tool_choice: None,
            reasoning: None,
            extra_params: serde_json::Map::new(),
        };
        let body = provider.build_body(&request);
        let input = body["input"].as_array().expect("input 应为数组");
        assert_eq!(input[0]["type"], "function_call");
        assert_eq!(input[0]["call_id"], "call_1");
        assert_eq!(input[1]["type"], "function_call_output");
        assert_eq!(input[1]["call_id"], "call_1");
        assert_eq!(input[1]["output"], "结果");
    }

    #[test]
    fn tools_are_flattened_without_function_wrapper() {
        let provider = ResponsesProvider::new("https://api.example.com/v1", "k").unwrap();
        let request = ChatRequest {
            model: "gpt-5".into(),
            messages: vec![user_message("hi")],
            temperature: 0.0,
            max_tokens: None,
            stream: false,
            tools: Some(vec![ToolSpec {
                name: "echo".into(),
                description: "回显".into(),
                parameters: json!({ "type": "object" }),
            }]),
            tool_choice: None,
            reasoning: None,
            extra_params: serde_json::Map::new(),
        };
        let body = provider.build_body(&request);
        assert_eq!(body["tools"][0]["type"], "function");
        assert_eq!(body["tools"][0]["name"], "echo");
        assert!(body["tools"][0].get("function").is_none());
    }

    #[test]
    fn parses_text_reasoning_and_completion() {
        let text = r#"{"type":"response.output_text.delta","delta":"你好"}"#;
        let chunk = parse_responses_event(text).expect("应解析成功");
        assert_eq!(chunk.text_delta.as_deref(), Some("你好"));

        let reasoning =
            r#"{"type":"response.reasoning_summary_text.delta","delta":"想一想"}"#;
        let chunk = parse_responses_event(reasoning).expect("应解析成功");
        assert_eq!(chunk.reasoning_delta.as_deref(), Some("想一想"));

        let done = r#"{"type":"response.completed","response":{"id":"r1"}}"#;
        assert!(parse_responses_event(done).expect("应解析成功").completed);
    }

    #[test]
    fn parses_function_call_added_and_arguments_delta() {
        let added = json!({
            "type": "response.output_item.added",
            "output_index": 2,
            "item": { "type": "function_call", "call_id": "call_9", "name": "echo" }
        })
        .to_string();
        let chunk = parse_responses_event(&added).expect("应解析成功");
        assert_eq!(chunk.tool_call_fragments.len(), 1);
        assert_eq!(chunk.tool_call_fragments[0].index, 2);
        assert_eq!(chunk.tool_call_fragments[0].id.as_deref(), Some("call_9"));
        assert_eq!(chunk.tool_call_fragments[0].name.as_deref(), Some("echo"));

        let delta = r#"{"type":"response.function_call_arguments.delta","output_index":2,"delta":"{\"a\""}"#;
        let chunk = parse_responses_event(delta).expect("应解析成功");
        assert_eq!(
            chunk.tool_call_fragments[0].arguments_fragment.as_deref(),
            Some("{\"a\"")
        );
    }

    #[test]
    fn failed_event_carries_message() {
        let failed = json!({
            "type": "response.failed",
            "response": { "error": { "message": "rate limited" } }
        })
        .to_string();
        let chunk = parse_responses_event(&failed).expect("应解析成功");
        assert_eq!(chunk.failed.as_deref(), Some("rate limited"));
    }

    #[test]
    fn unknown_events_are_ignored() {
        assert!(parse_responses_event(r#"{"type":"response.created"}"#).is_none());
        assert!(parse_responses_event("not json").is_none());
    }

    #[test]
    fn reasoning_effort_is_passed_through() {
        let provider = ResponsesProvider::new("https://api.example.com/v1", "k").unwrap();
        let request = ChatRequest {
            model: "o3".into(),
            messages: vec![user_message("hi")],
            temperature: 0.0,
            max_tokens: None,
            stream: false,
            tools: None,
            tool_choice: None,
            reasoning: Some(ReasoningParams::from_config("openai", "xhigh").expect("应产生参数")),
            extra_params: serde_json::Map::new(),
        };
        let body: Value = provider.build_body(&request);
        assert_eq!(body["reasoning"], json!({ "effort": "xhigh" }));

        // 「不发送」档位不写 reasoning 字段。
        let request = ChatRequest {
            reasoning: Some(ReasoningParams {
                dialect: ReasoningDialect::Openai,
                effort: "off".into(),
                budget_tokens: None,
                custom_param_name: None,
            }),
            ..request
        };
        let body: Value = provider.build_body(&request);
        assert!(body.get("reasoning").is_none());
    }

    #[test]
    fn temperature_zero_is_omitted() {
        let provider = ResponsesProvider::new("https://api.example.com/v1", "k").unwrap();
        let request = ChatRequest {
            model: "o3".into(),
            messages: vec![user_message("hi")],
            temperature: 0.0,
            max_tokens: None,
            stream: false,
            tools: None,
            tool_choice: None,
            reasoning: None,
            extra_params: serde_json::Map::new(),
        };
        let body: Value = provider.build_body(&request);
        assert!(
            body.get("temperature").is_none(),
            "温度 0 时不写该字段，避免推理模型报 400"
        );
    }
}
