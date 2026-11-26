//! 文档上传命令：把本地文件提取为可随消息发送的纯文本附件。

use std::path::Path;

use serde::Serialize;

use crate::error::{AppError, AppResult};
use crate::ingest::document::{DocumentTextSection, extract_document};

/// 单个附件允许发送的最大字符数；超出部分截断并提示。
pub const MAX_ATTACHMENT_CHARS: usize = 120_000;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadedDocument {
    pub name: String,
    pub text: String,
    pub warnings: Vec<String>,
    /// 上传时的本地绝对路径，仅用于后续复制原始依据，不进入请求正文。
    pub source_path: Option<String>,
}

#[tauri::command]
pub async fn extract_document_for_upload(path: String) -> AppResult<UploadedDocument> {
    let material = extract_document(Path::new(&path)).await?;
    let name = Path::new(&path)
        .file_name()
        .and_then(|value| value.to_str())
        .map(str::to_string)
        .unwrap_or_else(|| path.clone());
    let joined = join_sections(&material.texts);
    let trimmed = joined.trim();
    if trimmed.is_empty() {
        return Err(AppError::Document(
            "未从文件中提取到可发送的文本".into(),
        ));
    }
    let (text, truncated) = truncate_chars(trimmed, MAX_ATTACHMENT_CHARS);
    let mut warnings = material.warnings.clone();
    if truncated {
        warnings.push(format!(
            "文本过长，已截断到 {MAX_ATTACHMENT_CHARS} 字"
        ));
    }
    let source_path = std::path::absolute(Path::new(&path))
        .ok()
        .map(|value| value.to_string_lossy().into_owned());
    Ok(UploadedDocument {
        name,
        text,
        warnings,
        source_path,
    })
}

fn join_sections(sections: &[DocumentTextSection]) -> String {
    sections
        .iter()
        .filter_map(|section| {
            let text = section.text.trim();
            if text.is_empty() {
                return None;
            }
            Some(match &section.label {
                Some(label) => format!("### {label}\n{text}"),
                None => text.to_string(),
            })
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn truncate_chars(text: &str, max_chars: usize) -> (String, bool) {
    let mut chars = text.chars();
    let truncated: String = chars.by_ref().take(max_chars).collect();
    (truncated, chars.next().is_some())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ingest::document::{DocumentFormat, DocumentMaterial};

    fn section(index: usize, label: Option<&str>, text: &str) -> DocumentTextSection {
        DocumentTextSection {
            index,
            label: label.map(str::to_string),
            text: text.to_string(),
        }
    }

    #[test]
    fn sections_are_joined_with_labels() {
        let text = join_sections(&[
            section(0, None, "正文"),
            section(1, Some("Sheet1"), "A1"),
            section(2, None, "   "),
        ]);
        assert_eq!(text, "正文\n\n### Sheet1\nA1");
    }

    #[test]
    fn truncate_is_char_safe_and_reports_overflow() {
        let (text, truncated) = truncate_chars("你好世界", 2);
        assert_eq!(text, "你好");
        assert!(truncated);

        let (text, truncated) = truncate_chars("你好", 2);
        assert_eq!(text, "你好");
        assert!(!truncated);
    }

    #[test]
    fn material_without_text_is_rejected() {
        let material = DocumentMaterial {
            source_path: "demo.pdf".into(),
            format: DocumentFormat::Pdf,
            texts: vec![section(0, None, " ")],
            images: Vec::new(),
            warnings: Vec::new(),
        };
        assert!(join_sections(&material.texts).trim().is_empty());
    }
}
