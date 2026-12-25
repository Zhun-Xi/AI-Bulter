//! 文档上传命令：把本地文件提取为可随消息发送的纯文本附件。

use std::path::Path;

use serde::Serialize;
use tauri::State;

use crate::error::{AppError, AppResult};
use crate::ingest::document::{DocumentImage, DocumentTextSection, extract_document};
use crate::memory::hash::sha256_hex_bytes;
use crate::AppState;

/// 单个附件允许发送的最大字符数；超出部分截断并提示。
pub const MAX_ATTACHMENT_CHARS: usize = 120_000;
/// 图片/视频附件允许的最大字节数（20 MB）；超出直接拒绝，避免请求体过大。
pub const MAX_MEDIA_BYTES: u64 = 20 * 1024 * 1024;
/// 单个文档附件最多带出的内嵌图片数；超出按 section 归属优先保留。
pub const MAX_DOC_IMAGES: usize = 10;
/// 文档内嵌图片的落盘目录（相对数据目录）。
const ATTACHMENT_IMAGE_DIR: &str = "raw/attachments";
/// 多模态模型普遍接受的图片 MIME 白名单。
///
/// 提取层会把 emf/wmf/svg/tiff/bmp 也识别成图片，但这些格式主流视觉模型不接受，
/// 送到请求体只会让厂商报错，因此在这里收敛掉。
const SENDABLE_IMAGE_MIME_TYPES: [&str; 4] = ["image/png", "image/jpeg", "image/webp", "image/gif"];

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
    /// 文档内嵌图片；图片/视频附件与纯文本文件为空。
    pub images: Vec<UploadedImage>,
}

/// 文档内嵌图片的元信息；载体本身已落盘，前端只拿路径。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadedImage {
    pub name: String,
    pub mime_type: String,
    pub section_index: Option<usize>,
    /// segment 展示标签（「第 2 页」「幻灯片 2」）；装配提示词时用它说明图片归属。
    pub section_label: Option<String>,
    pub stored_path: String,
    pub size_bytes: u64,
}

/// 媒体按内容寻址写入 `<数据目录>/raw/attachments/<sha256>.<ext>`，返回受管副本路径。
async fn store_managed_media(
    data_dir: &Path,
    source: &Path,
    bytes: &[u8],
) -> AppResult<std::path::PathBuf> {
    let extension = source
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())
        .unwrap_or_else(|| "bin".to_string());
    let dir = data_dir.join(ATTACHMENT_IMAGE_DIR);
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|err| AppError::Document(format!("创建附件目录失败: {err}")))?;
    let digest = sha256_hex_bytes(bytes);
    let target = dir.join(format!("{digest}.{extension}"));
    if tokio::fs::metadata(&target).await.is_err() {
        tokio::fs::write(&target, bytes)
            .await
            .map_err(|err| AppError::Document(format!("保存附件失败: {err}")))?;
    }
    Ok(std::path::absolute(&target).unwrap_or(target))
}

/// 清洗前端传来的展示名：只保留文件名部分，去掉控制字符与首尾空白。
fn sanitize_pasted_name(name: &str) -> String {
    let base = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(name)
        .chars()
        .filter(|value| !value.is_control())
        .collect::<String>();
    let trimmed = base.trim();
    if trimmed.is_empty() {
        "粘贴的文件".to_string()
    } else {
        trimmed.to_string()
    }
}

async fn store_pasted_core(
    data_dir: &Path,
    name: &str,
    data_base64: &str,
) -> AppResult<UploadedDocument> {
    let bytes = base64_decode(data_base64)
        .map_err(|message| AppError::Document(format!("剪贴板数据无法解析: {message}")))?;
    if bytes.is_empty() {
        return Err(AppError::Document("剪贴板内容为空".into()));
    }
    if bytes.len() as u64 > MAX_MEDIA_BYTES {
        return Err(AppError::Document(format!(
            "粘贴的文件超过 {} MB 上限",
            MAX_MEDIA_BYTES / 1024 / 1024
        )));
    }
    let display_name = sanitize_pasted_name(name);
    // 媒体直接写入受管目录，避免 raw/pasted 再留一份重复副本。
    if let Some((kind, mime_type)) = media_info(Path::new(&display_name)) {
        let source_path = store_managed_media(data_dir, Path::new(&display_name), &bytes)
            .await?
            .to_string_lossy()
            .into_owned();
        return Ok(UploadedDocument {
            name: display_name,
            text: String::new(),
            warnings: Vec::new(),
            source_path: Some(source_path),
            kind: kind.to_string(),
            mime_type: Some(mime_type.to_string()),
            data_base64: Some(base64_encode(&bytes)),
            images: Vec::new(),
        });
    }
    // 文档写入持久化的 raw/pasted；提取完成后仍保留原件，便于后续打开原文件。
    let dir = data_dir.join("raw").join("pasted");
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|err| AppError::Document(format!("创建粘贴目录失败: {err}")))?;
    let target = dir.join(format!("{}-{display_name}", uuid::Uuid::new_v4()));
    tokio::fs::write(&target, &bytes)
        .await
        .map_err(|err| AppError::Document(format!("保存粘贴文件失败: {err}")))?;
    let target_text = target.to_string_lossy().into_owned();
    match extract_document_core_named(data_dir, &target_text, Some(&display_name)).await {
        Ok(mut document) => {
            // 文档附件的 sourcePath 指向 raw/pasted 原文件（不是仅供提取的临时副本）。
            document.source_path = std::path::absolute(&target)
                .ok()
                .map(|value| value.to_string_lossy().into_owned());
            Ok(document)
        }
        Err(error) => {
            let _ = tokio::fs::remove_file(&target).await;
            Err(error)
        }
    }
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
pub async fn extract_document_for_upload(
    state: State<'_, AppState>,
    path: String,
) -> AppResult<UploadedDocument> {
    extract_document_core(&state.data_dir, &path).await
}

/// 剪贴板里的文件没有本地路径：把字节交给后端暂存，再复用统一的提取链路。
/// 前端只传展示名与 base64，后端负责清洗文件名、限制体积与落盘。
#[tauri::command]
pub async fn store_pasted_attachment(
    state: State<'_, AppState>,
    name: String,
    data_base64: String,
) -> AppResult<UploadedDocument> {
    store_pasted_core(&state.data_dir, &name, &data_base64).await
}

/// 命令的实际实现；与 `State` 解耦，便于单元测试直接注入数据目录。
pub(crate) async fn extract_document_core(data_dir: &Path, path: &str) -> AppResult<UploadedDocument> {
    extract_document_core_named(data_dir, path, None).await
}

async fn extract_document_core_named(
    data_dir: &Path,
    path: &str,
    display_name: Option<&str>,
) -> AppResult<UploadedDocument> {
    reject_android_uri(path)?;
    let media = media_info(Path::new(path));
    let name = display_name
        .map(str::to_string)
        .unwrap_or_else(|| {
            Path::new(path)
                .file_name()
                .and_then(|value| value.to_str())
                .map(strip_uuid_prefix)
                .map(str::to_string)
                .unwrap_or_else(|| path.to_string())
        });
    // 图片/视频不做文本提取，直接读字节交给前端，发送时再编码进多模态消息体。
    if let Some((kind, mime_type)) = media {
        let metadata = tokio::fs::metadata(path)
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
        let bytes = tokio::fs::read(path)
            .await
            .map_err(|err| AppError::Document(format!("读取文件失败（{path}）: {err}")))?;
        // 媒体统一复制到应用受管目录：原文件之后被移动/删除，模型读取和界面预览都不受影响；
        // 内容寻址保证同一张图重复添加只落一份。
        let source_path = store_managed_media(data_dir, Path::new(path), &bytes)
            .await?
            .to_string_lossy()
            .into_owned();
        return Ok(UploadedDocument {
            name,
            text: String::new(),
            warnings: Vec::new(),
            source_path: Some(source_path),
            kind: kind.to_string(),
            mime_type: Some(mime_type.to_string()),
            data_base64: Some(base64_encode(&bytes)),
            images: Vec::new(),
        });
    }

    let material = extract_document(Path::new(path)).await?;
    let mut warnings = material.warnings.clone();
    // 内嵌图片按内容寻址落盘：文档本身只读，图片必须成为独立文件才能被后续请求引用。
    let images = land_document_images(data_dir, &material.images, &material.texts, &mut warnings)?;

    let joined = join_sections(&material.texts);
    let trimmed = joined.trim();
    // 纯图文档（扫描件、只有图的演示文稿）没有文本但图片非空，属于可发送的合法情况。
    if trimmed.is_empty() && images.is_empty() {
        return Err(AppError::Document("未从文件中提取到可发送的文本".into()));
    }
    let (text, truncated) = truncate_chars(trimmed, MAX_ATTACHMENT_CHARS);
    if truncated {
        warnings.push(format!("文本过长，已截断到 {MAX_ATTACHMENT_CHARS} 字"));
    }
    let source_path = std::path::absolute(Path::new(path))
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
        images,
    })
}

/// 把文档内嵌图片落盘，返回可随附件发送的元信息。
///
/// 三条规则按顺序生效：
/// 1. MIME 白名单——只保留主流视觉模型接受的格式，其余跳过并写 warning；
/// 2. 单图体积——超过 [`MAX_MEDIA_BYTES`] 跳过并写 warning；
/// 3. 数量上限——按「有 section 归属的优先」保留前 [`MAX_DOC_IMAGES`] 张。
///
/// 落盘路径是内容寻址的（`<sha256>.<ext>`），同一张图在多份文档里只存一份。
/// `sections` 用于把 `section_index` 翻译成可读标签（「第 2 页」「幻灯片 2」）：
/// 附件只持久化拼接后的正文，装配阶段再也拿不到分段标题，必须在这里一次性记下。
pub(crate) fn land_document_images(
    data_dir: &Path,
    images: &[DocumentImage],
    sections: &[DocumentTextSection],
    warnings: &mut Vec<String>,
) -> AppResult<Vec<UploadedImage>> {
    if images.is_empty() {
        return Ok(Vec::new());
    }

    let mut accepted: Vec<&DocumentImage> = Vec::new();
    let mut skipped_mime = 0usize;
    let mut skipped_size = 0usize;
    for image in images {
        if !SENDABLE_IMAGE_MIME_TYPES.contains(&image.mime_type.as_str()) {
            skipped_mime += 1;
            continue;
        }
        if image.bytes.len() as u64 > MAX_MEDIA_BYTES {
            skipped_size += 1;
            continue;
        }
        accepted.push(image);
    }
    if skipped_mime > 0 {
        warnings.push(format!(
            "{skipped_mime} 张图片的格式不受模型支持（仅支持 PNG/JPEG/WebP/GIF），已跳过"
        ));
    }
    if skipped_size > 0 {
        warnings.push(format!(
            "{skipped_size} 张图片超过 {} MB 上限，已跳过",
            MAX_MEDIA_BYTES / 1024 / 1024
        ));
    }

    // 有 section 归属的图片信息量更大（能对应到页码/幻灯片），优先保留。
    accepted.sort_by_key(|image| image.section_index.is_none());
    if accepted.len() > MAX_DOC_IMAGES {
        warnings.push(format!(
            "文档内嵌图片超过 {MAX_DOC_IMAGES} 张上限，仅保留前 {MAX_DOC_IMAGES} 张"
        ));
        accepted.truncate(MAX_DOC_IMAGES);
    }

    let dir = data_dir.join(ATTACHMENT_IMAGE_DIR);
    std::fs::create_dir_all(&dir).map_err(|err| {
        AppError::Document(format!("创建附件图片目录失败（{}）: {err}", dir.display()))
    })?;

    let mut landed = Vec::with_capacity(accepted.len());
    for image in accepted {
        let digest = sha256_hex_bytes(&image.bytes);
        let extension = image_extension(&image.mime_type);
        let target = dir.join(format!("{digest}.{extension}"));
        // 内容寻址：文件已存在说明同一张图已落过盘，直接复用。
        if !target.is_file() {
            std::fs::write(&target, &image.bytes).map_err(|err| {
                AppError::Document(format!("写入附件图片失败（{}）: {err}", target.display()))
            })?;
        }
        landed.push(UploadedImage {
            name: image_display_name(&image.file_name),
            mime_type: image.mime_type.clone(),
            section_index: image.section_index,
            section_label: image
                .section_index
                .and_then(|index| sections.iter().find(|section| section.index == index))
                .and_then(|section| section.label.clone()),
            stored_path: target.to_string_lossy().into_owned(),
            size_bytes: image.bytes.len() as u64,
        });
    }
    Ok(landed)
}

/// MIME 到落盘扩展名的映射；只处理白名单内的四种。
fn image_extension(mime_type: &str) -> &'static str {
    match mime_type {
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        _ => "png",
    }
}

/// 展示名取压缩包内路径的末段：`ppt/media/image1.png` → `image1.png`。
fn image_display_name(file_name: &str) -> String {
    file_name
        .rsplit(['/', '\\'])
        .next()
        .filter(|value| !value.is_empty())
        .unwrap_or(file_name)
        .to_string()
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

/// 标准 base64 解码；容忍换行/空白与缺失的末尾填充，遇到非法字符直接报错。
fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    fn value_of(byte: u8) -> Option<u8> {
        match byte {
            b'A'..=b'Z' => Some(byte - b'A'),
            b'a'..=b'z' => Some(byte - b'a' + 26),
            b'0'..=b'9' => Some(byte - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect();
    let trimmed = match cleaned.iter().position(|byte| *byte == b'=') {
        Some(index) => &cleaned[..index],
        None => &cleaned[..],
    };
    if trimmed.len() % 4 == 1 {
        return Err("base64 长度不合法".into());
    }
    let mut output = Vec::with_capacity(trimmed.len() / 4 * 3 + 2);
    let mut chunk = [0u8; 4];
    let mut chunk_len = 0usize;
    for &byte in trimmed {
        let value = value_of(byte).ok_or_else(|| "base64 含有非法字符".to_string())?;
        chunk[chunk_len] = value;
        chunk_len += 1;
        if chunk_len == 4 {
            output.push((chunk[0] << 2) | (chunk[1] >> 4));
            output.push((chunk[1] << 4) | (chunk[2] >> 2));
            output.push((chunk[2] << 6) | chunk[3]);
            chunk_len = 0;
        }
    }
    if chunk_len == 2 {
        output.push((chunk[0] << 2) | (chunk[1] >> 4));
    } else if chunk_len == 3 {
        output.push((chunk[0] << 2) | (chunk[1] >> 4));
        output.push((chunk[1] << 4) | (chunk[2] >> 2));
    }
    Ok(output)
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

    /// 命令实现需要数据目录落盘内嵌图片；测试统一用临时目录。
    fn temp_data_dir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("ai-bulter-doc-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("临时数据目录创建失败");
        dir
    }

    fn document_image(file_name: &str, mime_type: &str, bytes: &[u8], index: Option<usize>) -> DocumentImage {
        DocumentImage {
            id: format!("img-{}", index.map_or(0, |value| value + 1)),
            section_index: index,
            file_name: file_name.to_string(),
            mime_type: mime_type.to_string(),
            bytes: bytes.to_vec(),
        }
    }

    #[tokio::test]
    async fn upload_reads_local_image_as_media() {
        let dir = temp_data_dir();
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

        let uploaded = extract_document_core(&dir, &path.to_string_lossy())
            .await
            .expect("本地图片应能读取");
        assert_eq!(uploaded.kind, "image");
        assert_eq!(uploaded.mime_type.as_deref(), Some("image/png"));
        assert_eq!(uploaded.name, "sample.png");
        assert!(uploaded.data_base64.is_some(), "图片应按 base64 上送");
        assert!(uploaded.text.is_empty(), "图片不做文本提取");
        assert!(uploaded.images.is_empty(), "独立图片不产生内嵌图片");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn upload_rejects_content_uri_before_touching_filesystem() {
        let dir = temp_data_dir();
        let error = extract_document_core(
            &dir,
            "content://com.android.fileexplorer.myprovider/external_files/a.png",
        )
        .await
        .expect_err("content:// 应当被拒绝");
        assert!(
            !error.to_string().contains("os error"),
            "不应把 URI 当路径去打开：{error}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn plain_text_file_is_extracted_as_text_attachment() {
        let dir = temp_data_dir();
        let path = dir.join("notes.md");
        std::fs::write(&path, "# 标题\n\n正文".as_bytes()).expect("写测试文件失败");

        let uploaded = extract_document_core(&dir, &path.to_string_lossy())
            .await
            .expect("纯文本应能提取");
        assert_eq!(uploaded.kind, "text");
        assert_eq!(uploaded.name, "notes.md");
        assert!(uploaded.text.contains("# 标题"));
        assert!(uploaded.text.contains("正文"));
        assert!(uploaded.images.is_empty());
        assert!(uploaded.data_base64.is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn binary_disguised_as_markdown_is_rejected() {
        let dir = temp_data_dir();
        let path = dir.join("fake.md");
        std::fs::write(&path, b"PK\x03\x04\x00\x00binary").expect("写测试文件失败");

        let error = extract_document_core(&dir, &path.to_string_lossy())
            .await
            .expect_err("二进制内容应被拒绝");
        assert!(error.to_string().contains("疑似二进制文件"), "{error}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn document_images_are_landed_by_content_hash() {
        let dir = temp_data_dir();
        let mut warnings = Vec::new();
        let images = [
            document_image("word/media/image1.png", "image/png", b"\x89PNG-one", Some(0)),
            document_image("word/media/image2.png", "image/png", b"\x89PNG-two", Some(0)),
        ];

        let landed = land_document_images(&dir, &images, &[], &mut warnings).expect("落盘应成功");
        assert_eq!(landed.len(), 2);
        assert!(warnings.is_empty(), "{warnings:?}");
        for item in &landed {
            assert!(item.stored_path.ends_with(".png"), "{}", item.stored_path);
            let stored = std::fs::read(&item.stored_path).expect("落盘文件应存在");
            assert_eq!(stored.len() as u64, item.size_bytes);
            assert!(item.stored_path.contains("raw"), "路径应在 raw 下: {}", item.stored_path);
        }
        // 展示名取压缩包路径末段。
        assert_eq!(landed[0].name, "image1.png");
        assert_eq!(landed[1].name, "image2.png");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn identical_images_share_one_file() {
        let dir = temp_data_dir();
        let mut warnings = Vec::new();
        let images = [
            document_image("a.png", "image/png", b"same-bytes", Some(0)),
            document_image("b.png", "image/png", b"same-bytes", Some(1)),
        ];

        let landed = land_document_images(&dir, &images, &[], &mut warnings).expect("落盘应成功");
        assert_eq!(landed.len(), 2);
        assert_eq!(
            landed[0].stored_path, landed[1].stored_path,
            "内容相同的图片应复用同一落盘文件"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unsupported_image_mime_is_skipped_with_warning() {
        let dir = temp_data_dir();
        let mut warnings = Vec::new();
        let images = [
            document_image("word/media/a.emf", "image/emf", b"emf-bytes", Some(0)),
            document_image("word/media/b.png", "image/png", b"png-bytes", Some(0)),
        ];

        let landed = land_document_images(&dir, &images, &[], &mut warnings).expect("落盘应成功");
        assert_eq!(landed.len(), 1, "emf 必须被过滤");
        assert_eq!(landed[0].mime_type, "image/png");
        assert!(
            warnings.iter().any(|warning| warning.contains("格式不受模型支持")),
            "{warnings:?}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn images_are_capped_and_section_images_kept_first() {
        let dir = temp_data_dir();
        let mut warnings = Vec::new();
        let mut images = Vec::new();
        // 先放 3 张无归属图，再放 12 张有归属图；上限是 10，全部名额应给有归属的。
        for index in 0..3 {
            images.push(document_image(
                &format!("orphan-{index}.png"),
                "image/png",
                format!("orphan-{index}").as_bytes(),
                None,
            ));
        }
        for index in 0..12 {
            images.push(document_image(
                &format!("page-{index}.png"),
                "image/png",
                format!("page-{index}").as_bytes(),
                Some(index),
            ));
        }

        let landed = land_document_images(&dir, &images, &[], &mut warnings).expect("落盘应成功");
        assert_eq!(landed.len(), MAX_DOC_IMAGES);
        assert!(
            landed.iter().all(|item| item.section_index.is_some()),
            "有归属的图片应优先保留: {landed:?}"
        );
        assert!(
            warnings.iter().any(|warning| warning.contains("上限")),
            "{warnings:?}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn oversized_image_is_skipped() {
        let dir = temp_data_dir();
        let mut warnings = Vec::new();
        // 构造一张刚好超过上限的图片：只验证判定，不真的写 20MB。
        let oversized = vec![0u8; (MAX_MEDIA_BYTES + 1) as usize];
        let images = [document_image("huge.png", "image/png", &oversized, Some(0))];

        let landed = land_document_images(&dir, &images, &[], &mut warnings).expect("落盘应成功");
        assert!(landed.is_empty(), "超限图片必须跳过");
        assert!(
            warnings.iter().any(|warning| warning.contains("超过")),
            "{warnings:?}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn image_section_label_is_resolved_from_sections() {
        let dir = temp_data_dir();
        let mut warnings = Vec::new();
        let images = [
            document_image("page-2.png", "image/png", b"page-two", Some(1)),
            document_image("orphan.png", "image/png", b"orphan", None),
        ];
        // 与 PDF/PPT 提取结果的形状一致：label 是「第 N 页」/「幻灯片 N」。
        let sections = [
            section(0, Some("第 1 页"), "第一页正文"),
            section(1, Some("第 2 页"), "第二页正文"),
        ];

        let landed =
            land_document_images(&dir, &images, &sections, &mut warnings).expect("落盘应成功");
        let with_section = landed
            .iter()
            .find(|item| item.section_index == Some(1))
            .expect("应保留有归属的图片");
        assert_eq!(with_section.section_label.as_deref(), Some("第 2 页"));
        let orphan = landed
            .iter()
            .find(|item| item.section_index.is_none())
            .expect("应保留无归属的图片");
        assert_eq!(orphan.section_label, None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn no_images_produces_no_directory_side_effect() {
        let dir = temp_data_dir();
        let mut warnings = Vec::new();
        let landed = land_document_images(&dir, &[], &[], &mut warnings).expect("空输入应成功");
        assert!(landed.is_empty());
        assert!(!dir.join(ATTACHMENT_IMAGE_DIR).exists(), "无图片时不应创建目录");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn base64_decode_round_trips_and_rejects_invalid_input() {
        for sample in [b"".as_slice(), b"f", b"fo", b"foo", b"hello world"] {
            let encoded = base64_encode(sample);
            assert_eq!(base64_decode(&encoded).expect("解码应成功"), sample);
        }
        assert_eq!(
            base64_decode("aGVs\nbG8=").expect("空白应被容忍"),
            b"hello"
        );
        assert!(base64_decode("not-base64!").is_err());
    }

    #[tokio::test]
    async fn pasted_image_is_stored_as_content_addressed_copy() {
        let dir = temp_data_dir();
        let first = store_pasted_core(&dir, "粘贴的图片1.png", "aGVsbG8=")
            .await
            .expect("图片应保存成功");
        assert_eq!(first.name, "粘贴的图片1.png");
        assert_eq!(first.kind, "image");
        assert_eq!(first.mime_type.as_deref(), Some("image/png"));
        let path = first.source_path.expect("应返回受管副本路径");
        assert!(path.contains("raw"), "应落在数据目录 raw 下：{path}");
        assert!(path.contains("attachments"), "应落在受管附件目录：{path}");
        assert_eq!(std::fs::read(&path).unwrap(), b"hello");

        let second = store_pasted_core(&dir, "another-name.png", "aGVsbG8=")
            .await
            .expect("同内容图片应复用副本");
        assert_eq!(second.name, "another-name.png", "展示名应与存储名解耦");
        assert_eq!(
            second.source_path.as_deref(),
            Some(path.as_str()),
            "同内容应命中同一内容寻址路径"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn pasted_document_extracts_text_and_keeps_source() {
        let dir = temp_data_dir();
        let encoded = base64_encode("粘贴的文本内容".as_bytes());
        let document = store_pasted_core(&dir, "note.txt", &encoded)
            .await
            .expect("文本文件应提取成功");
        assert_eq!(document.name, "note.txt");
        assert_eq!(document.kind, "text");
        assert!(document.text.contains("粘贴的文本内容"));
        let source = document.source_path.expect("文档应保留 raw/pasted 原件");
        assert!(source.contains("pasted"), "文档原件路径：{source}");
        assert!(std::fs::metadata(&source).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
