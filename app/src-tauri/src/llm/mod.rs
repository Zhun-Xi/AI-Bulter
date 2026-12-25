//! 模型接入层：provider 抽象、OpenAI 兼容 SSE、提示词装配与钥匙串。

pub mod compaction;
pub mod context_budget;
pub mod extra_params;
pub mod model_metadata;
pub mod openai_compatible;
pub mod prompt_builder;
pub mod provider;
pub mod reasoning;
pub mod responses_api;
pub mod secret_store;
pub mod stream_event;

use crate::error::{AppError, AppResult};
use crate::store::models::ModelConfigHeader;

use openai_compatible::OpenAiCompatibleProvider;
use provider::ChatProvider;
use responses_api::ResponsesProvider;

/// 支持的协议格式：`chat` → `chat/completions`，`responses` → `/responses`。
pub const ALL_API_FORMATS: [&str; 2] = ["chat", "responses"];

/// OpenCode 要求客户端为每个会话发送稳定的会话头，用于路由与 prompt 缓存优化。
pub const OPENCODE_SESSION_HEADER: &str = "x-opencode-session";

/// 把已启用的自定义 HTTP 请求头附加到请求构造器；无效键/值静默跳过避免阻塞请求。
pub fn apply_custom_headers(
    mut builder: reqwest::RequestBuilder,
    headers: &[ModelConfigHeader],
) -> reqwest::RequestBuilder {
    for entry in headers {
        if !entry.enabled {
            continue;
        }
        let key = entry.key.trim();
        if key.is_empty() {
            continue;
        }
        if let (Ok(name), Ok(value)) = (
            reqwest::header::HeaderName::from_bytes(key.as_bytes()),
            reqwest::header::HeaderValue::from_str(&entry.value),
        ) {
            builder = builder.header(name, value);
        }
    }
    builder
}

/// 按配置里的 `api_format` 构造对应协议的 provider（可附带自定义请求头）。
///
/// 新增协议只需在这里加一个分支，调用方不必感知具体实现。
pub fn create_provider(
    api_format: &str,
    base_url: impl Into<String>,
    api_key: impl Into<String>,
) -> AppResult<Box<dyn ChatProvider>> {
    create_provider_with_headers(api_format, base_url, api_key, Vec::new())
}

fn is_opencode_base_url(base_url: &str) -> bool {
    reqwest::Url::parse(base_url.trim())
        .ok()
        .and_then(|url| url.host_str().map(str::to_ascii_lowercase))
        .is_some_and(|host| host == "opencode.ai" || host.ends_with(".opencode.ai"))
}

/// 指向 OpenCode 的请求自动补充 `x-opencode-session`：优先沿用调用方传入的会话 ID
/// （通常是本应用的 conversation_id），未提供时生成一次性 UUID。
/// 用户已在自定义请求头里启用同名头时不覆盖，避免重复发送。
fn with_opencode_session_header(
    base_url: &str,
    mut headers: Vec<ModelConfigHeader>,
    session_id: Option<&str>,
) -> Vec<ModelConfigHeader> {
    if !is_opencode_base_url(base_url) {
        return headers;
    }
    let has_custom_session_header = headers.iter().any(|entry| {
        entry.enabled
            && entry
                .key
                .trim()
                .eq_ignore_ascii_case(OPENCODE_SESSION_HEADER)
            && !entry.value.trim().is_empty()
    });
    if has_custom_session_header {
        return headers;
    }
    let session_id = session_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    headers.push(ModelConfigHeader {
        enabled: true,
        key: OPENCODE_SESSION_HEADER.to_string(),
        value: session_id,
    });
    headers
}

/// 为一次具体会话构造 provider；同一会话的后续请求沿用同一个 `session_id`。
pub fn create_provider_with_session(
    api_format: &str,
    base_url: impl Into<String>,
    api_key: impl Into<String>,
    custom_headers: Vec<ModelConfigHeader>,
    session_id: Option<&str>,
) -> AppResult<Box<dyn ChatProvider>> {
    let base_url = base_url.into();
    let custom_headers = with_opencode_session_header(&base_url, custom_headers, session_id);
    match api_format.trim().to_ascii_lowercase().as_str() {
        "chat" => Ok(Box::new(
            OpenAiCompatibleProvider::new(base_url, api_key)?.with_custom_headers(custom_headers),
        )),
        "responses" => Ok(Box::new(
            ResponsesProvider::new(base_url, api_key)?.with_custom_headers(custom_headers),
        )),
        other => Err(AppError::InvalidInput(format!(
            "不支持的 API 格式：{other}"
        ))),
    }
}

/// 兼容无会话上下文的调用（如连通性测试）：OpenCode 地址会生成一次性会话头。
pub fn create_provider_with_headers(
    api_format: &str,
    base_url: impl Into<String>,
    api_key: impl Into<String>,
    custom_headers: Vec<ModelConfigHeader>,
) -> AppResult<Box<dyn ChatProvider>> {
    create_provider_with_session(api_format, base_url, api_key, custom_headers, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn header(key: &str, value: &str) -> ModelConfigHeader {
        ModelConfigHeader {
            enabled: true,
            key: key.to_string(),
            value: value.to_string(),
        }
    }

    #[test]
    fn injects_opencode_session_header_for_opencode_hosts() {
        let headers = with_opencode_session_header(
            "https://opencode.ai/zen/go/v1",
            Vec::new(),
            Some("conversation-1"),
        );
        assert_eq!(headers.len(), 1);
        assert_eq!(headers[0].key, OPENCODE_SESSION_HEADER);
        assert_eq!(headers[0].value, "conversation-1");
    }

    #[test]
    fn generates_session_id_when_context_missing() {
        let headers =
            with_opencode_session_header("https://opencode.ai/zen/go/v1", Vec::new(), None);
        assert_eq!(headers.len(), 1);
        assert!(!headers[0].value.trim().is_empty());
    }

    #[test]
    fn keeps_user_configured_session_header() {
        let headers = with_opencode_session_header(
            "https://opencode.ai/zen/go/v1",
            vec![header("X-OpenCode-Session", "manual-session")],
            Some("conversation-1"),
        );
        assert_eq!(headers.len(), 1);
        assert_eq!(headers[0].value, "manual-session");
    }

    #[test]
    fn does_not_touch_other_providers() {
        let headers = with_opencode_session_header(
            "https://api.example.com/v1",
            Vec::new(),
            Some("conversation-1"),
        );
        assert!(headers.is_empty());
        assert!(!is_opencode_base_url("https://notopencode.ai/v1"));
    }
}
