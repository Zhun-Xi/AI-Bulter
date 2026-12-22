//! 远程 OpenAI 兼容词嵌入客户端：`POST {base_url}/embeddings`。
//!
//! 复刻对话客户端的鉴权与自定义请求头语义，返回 L2 归一化向量；
//! 任何错误信息都不包含明文 API Key。

use std::time::Duration;

use serde::Deserialize;
use serde_json::json;

use crate::error::{AppError, AppResult};
use crate::memory::vector::normalize_embedding;
use crate::store::models::ModelConfigHeader;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const ERROR_PREVIEW_CHARS: usize = 240;

#[derive(Debug, Clone)]
pub struct RemoteEmbeddingTarget {
    pub base_url: String,
    pub api_key: Option<String>,
    pub model: String,
    pub custom_headers: Vec<ModelConfigHeader>,
}

#[derive(Debug, Deserialize)]
struct EmbeddingsResponse {
    #[serde(default)]
    data: Vec<EmbeddingItem>,
}

#[derive(Debug, Deserialize)]
struct EmbeddingItem {
    #[serde(default)]
    index: Option<usize>,
    #[serde(default)]
    embedding: Vec<f32>,
}

/// 兼容 `base_url` 末尾有无斜杠两种写法，以及已以 `/embeddings` 结尾的情况。
pub fn embeddings_endpoint_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.ends_with("/embeddings") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/embeddings")
    }
}

/// 调用远程 `/embeddings` 接口并返回与 `texts` 等长的单位向量列表。
pub async fn request_embeddings(
    target: &RemoteEmbeddingTarget,
    texts: &[String],
) -> AppResult<Vec<Vec<f32>>> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    let model = target.model.trim();
    if model.is_empty() {
        return Err(AppError::InvalidInput("词嵌入模型 ID 不能为空".into()));
    }
    let base_url = target.base_url.trim();
    if base_url.is_empty() {
        return Err(AppError::InvalidInput("服务商 Base URL 不能为空".into()));
    }

    let client = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|err| AppError::Llm(format!("初始化词嵌入 HTTP 客户端失败：{err}")))?;

    let url = embeddings_endpoint_url(base_url);
    let body = json!({
        "model": model,
        "input": texts,
    });

    let mut request = client
        .post(&url)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .json(&body);

    if let Some(key) = target.api_key.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
        request = request.bearer_auth(key);
    }

    for header in &target.custom_headers {
        if !header.enabled {
            continue;
        }
        let key = header.key.trim();
        if key.is_empty() {
            continue;
        }
        if let (Ok(name), Ok(value)) = (
            reqwest::header::HeaderName::from_bytes(key.as_bytes()),
            reqwest::header::HeaderValue::from_str(header.value.trim()),
        ) {
            request = request.header(name, value);
        }
    }

    let response = request
        .send()
        .await
        .map_err(|err| AppError::Llm(format!("请求词嵌入接口失败：{err}")))?;
    let status = response.status();
    let payload = response
        .text()
        .await
        .map_err(|err| AppError::Llm(format!("读取词嵌入响应失败：{err}")))?;

    if !status.is_success() {
        return Err(AppError::Llm(format_http_error(status, &payload)));
    }

    parse_embeddings_response(&payload, texts.len())
}

/// 解析 OpenAI 兼容 `/embeddings` 响应体并按 `index` 排序、L2 归一化。
pub fn parse_embeddings_response(payload: &str, expected_count: usize) -> AppResult<Vec<Vec<f32>>> {
    let parsed: EmbeddingsResponse = serde_json::from_str(payload).map_err(|err| {
        AppError::Llm(format!(
            "词嵌入响应不是有效的 JSON：{err}"
        ))
    })?;

    if parsed.data.len() != expected_count {
        return Err(AppError::Llm(format!(
            "词嵌入返回数量不匹配：期望 {expected_count} 条，实际 {} 条",
            parsed.data.len()
        )));
    }

    let mut indexed: Vec<(usize, Vec<f32>)> = parsed
        .data
        .into_iter()
        .enumerate()
        .map(|(fallback_idx, item)| (item.index.unwrap_or(fallback_idx), item.embedding))
        .collect();
    indexed.sort_by_key(|(idx, _)| *idx);

    let mut expected_dim: Option<usize> = None;
    let mut vectors = Vec::with_capacity(indexed.len());
    for (_, mut vector) in indexed {
        if vector.is_empty() {
            return Err(AppError::Llm("词嵌入服务返回了空向量".into()));
        }
        if vector.iter().any(|value| !value.is_finite()) {
            return Err(AppError::Llm("词嵌入服务返回了无效数值（NaN/Inf）".into()));
        }
        match expected_dim {
            None => expected_dim = Some(vector.len()),
            Some(dim) if dim != vector.len() => {
                return Err(AppError::Llm(format!(
                    "同批词嵌入向量维度不一致：{dim} vs {}",
                    vector.len()
                )));
            }
            Some(_) => {}
        }
        normalize_embedding(&mut vector);
        vectors.push(vector);
    }

    Ok(vectors)
}

fn format_http_error(status: reqwest::StatusCode, body: &str) -> String {
    let detail = extract_error_message(body);
    let hint = match status.as_u16() {
        401 | 403 => "鉴权失败，请检查服务商 API Key",
        404 => "未找到 /embeddings 接口或模型不存在",
        429 => "请求过于频繁或额度不足",
        500..=599 => "服务端内部错误",
        _ => "请求失败",
    };
    if let Some(detail) = detail {
        format!("词嵌入接口返回 HTTP {}（{hint}）：{detail}", status.as_u16())
    } else {
        format!("词嵌入接口返回 HTTP {}（{hint}）", status.as_u16())
    }
}

fn extract_error_message(body: &str) -> Option<String> {
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(body) {
        let candidate = value
            .pointer("/error/message")
            .and_then(|v| v.as_str())
            .or_else(|| value.get("message").and_then(|v| v.as_str()))
            .or_else(|| value.get("detail").and_then(|v| v.as_str()));
        if let Some(text) = candidate.map(str::trim).filter(|t| !t.is_empty()) {
            return Some(truncate_chars(text, ERROR_PREVIEW_CHARS));
        }
    }
    let trimmed = body.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(truncate_chars(trimmed, ERROR_PREVIEW_CHARS))
    }
}

fn truncate_chars(value: &str, max_chars: usize) -> String {
    value.chars().take(max_chars).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_url_handles_trailing_slash_and_existing_suffix() {
        assert_eq!(
            embeddings_endpoint_url("https://api.openai.com/v1"),
            "https://api.openai.com/v1/embeddings"
        );
        assert_eq!(
            embeddings_endpoint_url("https://api.openai.com/v1/"),
            "https://api.openai.com/v1/embeddings"
        );
        assert_eq!(
            embeddings_endpoint_url("https://api.openai.com/v1/embeddings"),
            "https://api.openai.com/v1/embeddings"
        );
    }

    #[test]
    fn parse_embeddings_sorts_by_index_and_normalizes() {
        let payload = r#"{
            "object": "list",
            "data": [
                { "index": 1, "embedding": [0.0, 4.0] },
                { "index": 0, "embedding": [3.0, 4.0] }
            ]
        }"#;
        let vectors = parse_embeddings_response(payload, 2).expect("解析应成功");
        assert_eq!(vectors.len(), 2);
        assert!((vectors[0][0] - 0.6).abs() < 1e-5);
        assert!((vectors[0][1] - 0.8).abs() < 1e-5);
        assert!((vectors[1][0] - 0.0).abs() < 1e-5);
        assert!((vectors[1][1] - 1.0).abs() < 1e-5);
    }

    #[test]
    fn parse_embeddings_rejects_mismatched_count_or_empty_vector() {
        let short = r#"{"data":[{"index":0,"embedding":[1.0,2.0]}]}"#;
        assert!(parse_embeddings_response(short, 2).is_err());

        let empty = r#"{"data":[{"index":0,"embedding":[]}]}"#;
        assert!(parse_embeddings_response(empty, 1).is_err());

        let mismatched_dim = r#"{"data":[{"index":0,"embedding":[1.0,2.0]},{"index":1,"embedding":[1.0]}]}"#;
        assert!(parse_embeddings_response(mismatched_dim, 2).is_err());
    }

    #[test]
    fn format_http_error_extracts_openai_message() {
        let msg = format_http_error(
            reqwest::StatusCode::UNAUTHORIZED,
            r#"{"error":{"message":"Incorrect API key provided"}}"#,
        );
        assert!(msg.contains("401"));
        assert!(msg.contains("Incorrect API key provided"));
    }
}
