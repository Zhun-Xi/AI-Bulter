//! 文档上传命令：把本地文件提取为可随消息发送的纯文本附件。

use std::path::Path;

use serde::Serialize;

use crate::error::{AppError, AppResult};
use crate::ingest::document::{DocumentTextSection, extract_document};

/// 单个附件允许发送的最大字符数；超出部分截断并提示。
pub const MAX_ATTACHMENT_CHARS: usize = 120_000;
/// 图片/视频附件允许的最大字节数（20 MB）；超出直接拒绝，避免请求体过大。
pub const MAX_MEDIA_BYTES: u64 = 20 * 1024 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadedDocument {
    pub name: String,
    pub text: String,
    pub warnings: Vec<String>,
    /// 上传时的本地绝对路径，仅用于后续复制原始依据，不进入请求正文。
    pub source_path: Option<String>,
    /// 附件类别：`text` / `image` / `video`。
    pub kind: String,
    /// 图片/视频的 MIME；文档为 `None`。
    pub mime_type: Option<String>,
    /// 图片/视频的 base64 载荷；文档为 `None`。不落库，仅随本次请求发送。
    pub data_base64: Option<String>,
}

/// 按扩展名推断媒体类别与 MIME；不是媒体时返回 `None`。
fn media_info(path: &Path) -> Option<(&'static str, &'static str)> {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)?;
    Some(match extension.as_str() {
        "png" => ("image", "image/png"),
        "jpg" | "jpeg" => ("image", "image/jpeg"),
        "webp" => ("image", "image/webp"),
        "gif" => ("image", "image/gif"),
        "mp4" => ("video", "video/mp4"),
        "webm" => ("video", "video/webm"),
        "mov" => ("video", "video/quicktime"),
        _ => return None,
    })
}

/// Android 文件选择器回传的是 content:// URI，由原生桥复制成真实路径后再进来。
/// 走到这里说明某个调用点漏接了桥，给出可操作提示，而不是让 fs 报 os error 2。
const ANDROID_URI_PREFIX: &str = "content://";

fn reject_android_uri(path: &str) -> AppResult<()> {
    if path.trim_start().starts_with(ANDROID_URI_PREFIX) {
        return Err(AppError::Document(
            "Android 文件选择器返回的是 content:// 地址，无法作为本地路径读取；请重新选择文件".into(),
        ));
    }
    Ok(())
}

/// Android 原生桥复制附件时会加 `<uuid>-` 前缀避免重名；展示名要把它剥掉。
fn strip_uuid_prefix(name: &str) -> &str {
    let bytes = name.as_bytes();
    // 形如 8-4-4-4-12 的十六进制 + 一个连字符，共 37 字节。
    if bytes.len() <= 37 {
        return name;
    }
    let (head, rest) = name.split_at(36);
    let is_uuid = head
        .char_indices()
        .all(|(index, value)| match index {
            8 | 13 | 18 | 23 => value == '-',
            _ => value.is_ascii_hexdigit(),
        })
        && head.chars().filter(|value| *value == '-').count() == 4;
    if is_uuid && rest.starts_with('-') {
        return &rest[1..];
    }
    name
}

#[tauri::command]
pub async fn extract_document_for_upload(path: String) -> AppResult<UploadedDocument> {
    reject_android_uri(&path)?;
    let media = media_info(Path::new(&path));
    let name = Path::new(&path)
        .file_name()
        .and_then(|value| value.to_str())
        .map(strip_uuid_prefix)
        .map(str::to_string)
        .unwrap_or_else(|| path.clone());
    // 图片/视频不做文本提取，直接读字节交给前端，发送时再编码进多模态消息体。
    if let Some((kind, mime_type)) = media {
        let metadata = tokio::fs::metadata(&path)
            .await
            .map_err(|err| AppError::Document(format!("无法读取文件信息（{path}）: {err}")))?;
        if !metadata.is_file() {
            return Err(AppError::Document(format!("不是普通文件: {path}")));
        }
        if metadata.len() > MAX_MEDIA_BYTES {
            return Err(AppError::Document(format!(
                "{} 超过 {} MB 上限",
                name,
                MAX_MEDIA_BYTES / 1024 / 1024
            )));
        }
        let bytes = tokio::fs::read(&path)
            .await
            .map_err(|err| AppError::Document(format!("读取文件失败（{path}）: {err}")))?;
        let source_path = std::path::absolute(Path::new(&path))
            .ok()
            .map(|value| value.to_string_lossy().into_owned());
        return Ok(UploadedDocument {
            name,
            text: String::new(),
            warnings: Vec::new(),
            source_path,
            kind: kind.to_string(),
            mime_type: Some(mime_type.to_string()),
            data_base64: Some(base64_encode(&bytes)),
        });
    }

    let material = extract_document(Path::new(&path)).await?;
    let joined = join_sections(&material.texts);
    let trimmed = joined.trim();
    if trimmed.is_empty() {
        return Err(AppError::Document("未从文件中提取到可发送的文本".into()));
    }
    let (text, truncated) = truncate_chars(trimmed, MAX_ATTACHMENT_CHARS);
    let mut warnings = material.warnings.clone();
    if truncated {
        warnings.push(format!("文本过长，已截断到 {MAX_ATTACHMENT_CHARS} 字"));
    }
    let source_path = std::path::absolute(Path::new(&path))
        .ok()
        .map(|value| value.to_string_lossy().into_owned());
    Ok(UploadedDocument {
        name,
        text,
        warnings,
        source_path,
        kind: "text".to_string(),
        mime_type: None,
        data_base64: None,
    })
}

/// 标准 base64 编码；不引入额外依赖，按 3 字节一组处理。
pub(crate) fn base64_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut encoded = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        encoded.push(ALPHABET[(triple >> 18) as usize & 0x3f] as char);
        encoded.push(ALPHABET[(triple >> 12) as usize & 0x3f] as char);
        encoded.push(if chunk.len() > 1 {
            ALPHABET[(triple >> 6) as usize & 0x3f] as char
        } else {
            '='
        });
        encoded.push(if chunk.len() > 2 {
            ALPHABET[triple as usize & 0x3f] as char
        } else {
            '='
        });
    }
    encoded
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

    #[test]
    fn base64_matches_reference_vectors() {
        // RFC 4648 标准测试向量。
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(base64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn media_extensions_map_to_kind_and_mime() {
        assert_eq!(
            media_info(Path::new("a.PNG")),
            Some(("image", "image/png")),
            "扩展名应大小写不敏感"
        );
        assert_eq!(
            media_info(Path::new("b.jpeg")),
            Some(("image", "image/jpeg"))
        );
        assert_eq!(
            media_info(Path::new("c.mp4")),
            Some(("video", "video/mp4"))
        );
        assert_eq!(media_info(Path::new("d.docx")), None, "文档不是媒体");
        assert_eq!(media_info(Path::new("noext")), None);
    }

    #[test]
    fn uuid_prefix_is_stripped_from_display_name() {
        let prefixed = "3a7c3946-10e1-4868-8a24-d25ef1d99a21-photo.png";
        assert_eq!(strip_uuid_prefix(prefixed), "photo.png");
        // 不是 uuid 的普通文件名保持原样。
        assert_eq!(strip_uuid_prefix("photo.png"), "photo.png");
        assert_eq!(
            strip_uuid_prefix("3a7c3946-10e1-4868-8a24-d25ef1d99a21"),
            "3a7c3946-10e1-4868-8a24-d25ef1d99a21",
            "只有 uuid 没有后续文件名时不剥"
        );
    }

    #[test]
    fn android_content_uri_is_rejected_with_actionable_message() {
        let error = reject_android_uri(
            "content://com.android.fileexplorer.myprovider/external_files/a.png",
        )
        .expect_err("content:// 必须被拒绝");
        let message = error.to_string();
        assert!(
            message.contains("content://"),
            "错误里要指明这是 URI 而不是本地路径：{message}"
        );
        assert!(
            message.contains("重新选择文件"),
            "错误里要给出可操作建议：{message}"
        );
        // 普通本地路径不能被误拦。
        assert!(reject_android_uri(r"D:\pics\a.png").is_ok());
        assert!(reject_android_uri("/storage/emulated/0/a.png").is_ok());
    }

    #[tokio::test]
    async fn upload_reads_local_image_as_media() {
        let dir = std::env::temp_dir().join(format!("ai-bulter-upload-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("临时目录创建失败");
        let path = dir.join("sample.png");
        // 1x1 PNG；只验证读字节与分类，不解析像素。
        let png_bytes: [u8; 67] = [
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
            0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78,
            0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
            0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
        ];
        std::fs::write(&path, png_bytes).expect("写测试图片失败");

        let uploaded = extract_document_for_upload(path.to_string_lossy().into_owned())
            .await
            .expect("本地图片应能读取");
        assert_eq!(uploaded.kind, "image");
        assert_eq!(uploaded.mime_type.as_deref(), Some("image/png"));
        assert_eq!(uploaded.name, "sample.png");
        assert!(uploaded.data_base64.is_some(), "图片应按 base64 上送");
        assert!(uploaded.text.is_empty(), "图片不做文本提取");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn upload_rejects_content_uri_before_touching_filesystem() {
        let error = extract_document_for_upload(
            "content://com.android.fileexplorer.myprovider/external_files/a.png".into(),
        )
        .await
        .expect_err("content:// 应当被拒绝");
        assert!(
            !error.to_string().contains("os error"),
            "不应把 URI 当路径去打开：{error}"
        );
    }
}
