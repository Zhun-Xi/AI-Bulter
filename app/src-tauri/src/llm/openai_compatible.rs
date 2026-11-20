//! OpenAI 兼容协议实现：`base_url` + `api_key` + `model`，SSE 流式解析。

use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use futures_util::stream::{self, BoxStream};
use futures_util::StreamExt;
use reqwest_eventsource::retry::Never;
use reqwest_eventsource::{Event, EventSource};
use serde_json::json;

use crate::error::{AppError, AppResult};

use super::provider::{ChatProvider, ChatRequest, ChatTokenStream};

pub const PROVIDER_ID: &str = "openai-compatible";
const RESPONSE_BODY_PREVIEW_CHARS: usize = 200;

pub struct OpenAiCompatibleProvider {
    client: reqwest::Client,
    base_url: String,
    api_key: String,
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
        })
    }

    /// 兼容 `base_url` 末尾有无斜杠两种写法。
    fn chat_completions_url(&self) -> String {
        format!(
            "{}/chat/completions",
            self.base_url.trim_end_matches('/')
        )
    }

    fn build_body(&self, request: &ChatRequest) -> serde_json::Value {
        let mut body = json!({
            "model": request.model,
            "messages": request.messages,
            "temperature": request.temperature,
            "stream": request.stream,
        });
        if let Some(max_tokens) = request.max_tokens {
            body["max_tokens"] = json!(max_tokens);
        }
        body
    }
}

impl ChatProvider for OpenAiCompatibleProvider {
    fn provider_id(&self) -> &'static str {
        PROVIDER_ID
    }

    fn send_stream(
        &self,
        request: ChatRequest,
    ) -> Pin<Box<dyn Future<Output = AppResult<ChatTokenStream>> + Send + '_>> {
        Box::pin(async move {
            let url = self.chat_completions_url();
            let builder = self
                .client
                .post(url)
                .bearer_auth(&self.api_key)
                .json(&self.build_body(&request));
            let mut event_source = EventSource::new(builder)
                .map_err(|err| AppError::Llm(format!("创建流式请求失败: {err}")))?;
            // 关闭自动重连：失败即上报，由前端决定是否重试。
            event_source.set_retry_policy(Box::new(Never));

            let stream: BoxStream<'static, AppResult<String>> =
                Box::pin(stream::try_unfold(event_source, |mut event_source| async move {
                    loop {
                        match event_source.next().await {
                            Some(Ok(Event::Open)) => continue,
                            Some(Ok(Event::Message(message))) => {
                                if message.data.trim() == "[DONE]" {
                                    event_source.close();
                                    return Ok(None);
                                }
                                if let Some(text) = parse_delta_content(&message.data)
                                    && !text.is_empty()
                                {
                                    return Ok(Some((text, event_source)));
                                }
                            }
                            Some(Err(reqwest_eventsource::Error::InvalidStatusCode(
                                status,
                                response,
                            ))) => {
                                let body = response.text().await.unwrap_or_default();
                                return Err(AppError::Llm(format!(
                                    "HTTP {}: {}",
                                    status.as_u16(),
                                    truncate_text(&body, RESPONSE_BODY_PREVIEW_CHARS)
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
                                return Err(AppError::Llm(format!("流式请求失败: {err}")));
                            }
                            None => return Ok(None),
                        }
                    }
                }));
            Ok(stream)
        })
    }

    fn send_once(
        &self,
        request: ChatRequest,
    ) -> Pin<Box<dyn Future<Output = AppResult<String>> + Send + '_>> {
        Box::pin(async move {
            let url = self.chat_completions_url();
            let response = self
                .client
                .post(url)
                .bearer_auth(&self.api_key)
                .json(&self.build_body(&request))
                .send()
                .await
                .map_err(|err| AppError::Llm(format!("网络请求失败: {err}")))?;
            let status = response.status();
            let body = response
                .text()
                .await
                .map_err(|err| AppError::Llm(format!("读取响应失败: {err}")))?;
            if !status.is_success() {
                return Err(AppError::Llm(format!(
                    "HTTP {}: {}",
                    status.as_u16(),
                    truncate_text(&body, RESPONSE_BODY_PREVIEW_CHARS)
                )));
            }
            Ok(body)
        })
    }
}

/// 解析 `choices[0].delta.content`；解析失败或没有增量时返回 `None`（忽略内部心跳等）。
fn parse_delta_content(data: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(data).ok()?;
    value
        .pointer("/choices/0/delta/content")
        .and_then(|content| content.as_str())
        .map(str::to_string)
}

fn truncate_text(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    trimmed.chars().take(max_chars).collect::<String>() + "…"
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn parse_delta_content_reads_choice_delta() {
        let data = r#"{"choices":[{"delta":{"content":"你好"}}]}"#;
        assert_eq!(parse_delta_content(data), Some("你好".to_string()));
        assert_eq!(parse_delta_content(r#"{"choices":[{"delta":{}}]}"#), None);
        assert_eq!(parse_delta_content("not-json"), None);
    }

    #[test]
    fn truncate_text_is_char_safe() {
        let text = "字".repeat(300);
        let truncated = truncate_text(&text, 200);
        assert_eq!(truncated.chars().count(), 201);
        assert!(truncated.ends_with('…'));
        assert_eq!(truncate_text(" 短 ", 200), "短");
    }
}
