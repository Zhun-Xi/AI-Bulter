//! PDF 按页文本与页面图提取：用 `pdf-extract` 读取文本层，用 `hayro` 把每页渲染成 PNG。
//!
//! 扫描件没有文本层属于正常情况：文本 section 为空字符串，页面图照常返回，
//! 只额外写一条 warning，交由后续多模态模型直接读图。

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;

use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_syntax::{LoadPdfError, Pdf};
use hayro::{PixmapSettings, RenderCache, RenderSettings, render};

use super::{
    DocumentFormat, DocumentImage, DocumentMaterial, DocumentTextSection, MAX_PDF_PAGES_RENDERED,
};
use crate::error::{AppError, AppResult};

/// 页面渲染缩放比例；1.5 在清晰度与内存占用之间取平衡。
const RENDER_SCALE: f32 = 1.5;
/// PDF 没有可用文本层时的提示。
const SCANNED_PDF_WARNING: &str = "未检测到文本层，可能为扫描件";

/// 提取 PDF：逐页取文本，并把前 [`MAX_PDF_PAGES_RENDERED`] 页渲染为 PNG。
pub(crate) fn extract(path: &Path, format: DocumentFormat) -> AppResult<DocumentMaterial> {
    let bytes = std::fs::read(path)
        .map_err(|err| AppError::Document(format!("读取 PDF 失败（{}）: {err}", path.display())))?;

    let mut warnings = Vec::new();
    let texts = extract_page_texts(&bytes)?;
    if texts.iter().all(|section| section.text.trim().is_empty()) {
        warnings.push(SCANNED_PDF_WARNING.to_string());
    }

    let pdf = Pdf::new(bytes).map_err(|err| match err {
        LoadPdfError::Decryption(_) => AppError::Document("PDF 已加密，暂不支持".into()),
        LoadPdfError::Invalid => AppError::Document("PDF 结构损坏或无法解析".into()),
    })?;
    let images = render_page_images(&pdf, MAX_PDF_PAGES_RENDERED, &mut warnings)?;

    Ok(DocumentMaterial {
        source_path: path.display().to_string(),
        format,
        texts,
        images,
        warnings,
    })
}

/// 按页提取文本；加密或解析失败时返回可读错误，不返回部分结果。
///
/// `pdf-extract` 遇到不支持的中文 CMap 编码（如 `UniGB-UTF16-H`）会直接 panic，
/// 因此这里必须独立捕获，否则异常会穿透到 tokio worker，被上层包装成不可读的
/// 「文档提取线程异常终止」。
fn extract_page_texts(bytes: &[u8]) -> AppResult<Vec<DocumentTextSection>> {
    let extracted = catch_unwind(AssertUnwindSafe(|| {
        pdf_extract::extract_text_from_mem_by_pages(bytes)
    }));

    let pages = match extracted {
        Ok(Ok(pages)) => pages,
        Ok(Err(err)) => {
            let message = err.to_string();
            let lowered = message.to_ascii_lowercase();
            if lowered.contains("encrypt") || lowered.contains("password") {
                return Err(AppError::Document("PDF 已加密，暂不支持".into()));
            }
            return Err(AppError::Document(format!("PDF 文本提取失败: {message}")));
        }
        Err(payload) => return Err(AppError::Document(unsupported_pdf_encoding_message(&payload))),
    };

    Ok(pages
        .into_iter()
        .enumerate()
        .map(|(index, text)| DocumentTextSection {
            index,
            label: Some(format!("第 {} 页", index + 1)),
            text,
        })
        .collect())
}

/// 从 panic 载荷里取出可读原因，拼成面向用户的中文提示。
///
/// 常见载荷是 `unsupported encoding UniGB-UTF16-H`：把编码名原样保留，
/// 便于用户对照与反馈；同时给出可执行建议（另存为 PDF/A 或换格式）。
fn unsupported_pdf_encoding_message(payload: &Box<dyn std::any::Any + Send>) -> String {
    let reason = panic_payload_text(payload.as_ref());
    let encoding = extract_unsupported_encoding(&reason);
    match encoding {
        Some(encoding) => format!(
            "该 PDF 使用了暂不支持的中文编码（{encoding}），请用其他阅读器另存为 PDF/A 或换用 docx 后重试"
        ),
        None => format!(
            "该 PDF 的文本层无法解析（{reason}），请另存为 PDF/A 或换用 docx 后重试"
        ),
    }
}

/// 把 panic 载荷转成字符串；`&str` 与 `String` 是 pdf-extract 的两种常见形态。
fn panic_payload_text(payload: &(dyn std::any::Any + Send)) -> String {
    if let Some(text) = payload.downcast_ref::<&str>() {
        return (*text).to_string();
    }
    if let Some(text) = payload.downcast_ref::<String>() {
        return text.clone();
    }
    "未知原因".to_string()
}

/// 从 `unsupported encoding UniGB-UTF16-H` 这类消息里抽出编码名。
fn extract_unsupported_encoding(reason: &str) -> Option<&str> {
    const MARKER: &str = "unsupported encoding";
    let index = reason.find(MARKER)? + MARKER.len();
    let rest = reason[index..].trim();
    let encoding = rest.split_whitespace().next()?;
    if encoding.is_empty() {
        None
    } else {
        Some(encoding)
    }
}

/// 逐页渲染为 PNG；单页失败写 warning 并继续，全部失败时返回错误。
fn render_page_images(
    pdf: &Pdf,
    max_pages: usize,
    warnings: &mut Vec<String>,
) -> AppResult<Vec<DocumentImage>> {
    let pages = pdf.pages();
    let page_count = pages.len();
    if page_count == 0 {
        return Err(AppError::Document("PDF 没有可渲染的页面".into()));
    }
    if page_count > max_pages {
        warnings.push(format!("PDF 共 {page_count} 页，仅渲染前 {max_pages} 页"));
    }

    let render_count = page_count.min(max_pages);
    let cache = RenderCache::new();
    let interpreter_settings = InterpreterSettings::default();
    let render_settings = RenderSettings::default();
    let pixmap_settings = PixmapSettings {
        x_scale: RENDER_SCALE,
        y_scale: RENDER_SCALE,
        ..Default::default()
    };

    let mut images = Vec::with_capacity(render_count);
    let mut failed_pages = 0usize;
    for (index, page) in pages.iter().take(render_count).enumerate() {
        let rendered = catch_unwind(AssertUnwindSafe(|| {
            render(
                page,
                &cache,
                &interpreter_settings,
                &render_settings,
                &pixmap_settings,
            )
            .into_png()
        }));

        match rendered {
            Ok(Ok(png_bytes)) => images.push(DocumentImage {
                id: format!("img-{}", index + 1),
                section_index: Some(index),
                file_name: format!("page-{}.png", index + 1),
                mime_type: "image/png".into(),
                bytes: png_bytes,
            }),
            Ok(Err(err)) => {
                failed_pages += 1;
                warnings.push(format!("第 {} 页 PNG 编码失败，已跳过: {err}", index + 1));
            }
            Err(_) => {
                failed_pages += 1;
                warnings.push(format!("第 {} 页渲染失败，已跳过", index + 1));
            }
        }
    }

    if failed_pages == render_count {
        return Err(AppError::Document("PDF 所有页面渲染失败".into()));
    }
    Ok(images)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use tempfile::TempDir;

    use super::*;

    const TEXT_CONTENT: &str = "BT /F1 18 Tf 20 100 Td (Hello PDF) Tj ET";
    const GRAPHICS_CONTENT: &str = "0 0 100 100 re f";

    /// 用纯 Rust 构造最小合法 PDF：正确的 xref 偏移、内嵌标准 Helvetica。
    fn build_pdf(page_contents: &[&str]) -> Vec<u8> {
        const CATALOG_OBJECT: u32 = 1;
        const PAGES_OBJECT: u32 = 2;
        const FONT_OBJECT: u32 = 3;
        const FIRST_PAGE_OBJECT: u32 = 4;

        let object_number = |page_index: usize| FIRST_PAGE_OBJECT + 2 * page_index as u32;
        let kids = (0..page_contents.len())
            .map(|index| format!("{} 0 R", object_number(index)))
            .collect::<Vec<_>>()
            .join(" ");

        let mut objects: Vec<(u32, Vec<u8>)> = vec![
            (
                CATALOG_OBJECT,
                format!("<< /Type /Catalog /Pages {PAGES_OBJECT} 0 R >>").into_bytes(),
            ),
            (
                PAGES_OBJECT,
                format!(
                    "<< /Type /Pages /Kids [{kids}] /Count {} >>",
                    page_contents.len()
                )
                .into_bytes(),
            ),
            (
                FONT_OBJECT,
                b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
            ),
        ];
        for (index, content) in page_contents.iter().enumerate() {
            let page_object = object_number(index);
            let content_object = page_object + 1;
            objects.push((
                page_object,
                format!(
                    "<< /Type /Page /Parent {PAGES_OBJECT} 0 R /MediaBox [0 0 612 792] \
                     /Resources << /Font << /F1 {FONT_OBJECT} 0 R >> >> \
                     /Contents {content_object} 0 R >>"
                )
                .into_bytes(),
            ));
            let mut stream = format!("<< /Length {} >>\nstream\n", content.len()).into_bytes();
            stream.extend_from_slice(content.as_bytes());
            stream.extend_from_slice(b"\nendstream");
            objects.push((content_object, stream));
        }
        objects.sort_by_key(|(number, _)| *number);

        let mut pdf = b"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n".to_vec();
        let mut offsets = Vec::with_capacity(objects.len());
        for (number, body) in &objects {
            offsets.push(pdf.len());
            pdf.extend_from_slice(format!("{number} 0 obj\n").as_bytes());
            pdf.extend_from_slice(body);
            pdf.extend_from_slice(b"\nendobj\n");
        }

        let xref_offset = pdf.len();
        let object_count = objects.len() + 1;
        pdf.extend_from_slice(format!("xref\n0 {object_count}\n").as_bytes());
        pdf.extend_from_slice(b"0000000000 65535 f \n");
        for offset in &offsets {
            pdf.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        pdf.extend_from_slice(
            format!(
                "trailer\n<< /Size {object_count} /Root {CATALOG_OBJECT} 0 R >>\n\
                 startxref\n{xref_offset}\n%%EOF\n"
            )
            .as_bytes(),
        );
        pdf
    }

    fn write_pdf(dir: &TempDir, name: &str, bytes: &[u8]) -> PathBuf {
        let path = dir.path().join(name);
        std::fs::write(&path, bytes).expect("写入测试 PDF 失败");
        path
    }

    #[test]
    fn extracts_page_text_and_renders_png() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = write_pdf(&dir, "hello.pdf", &build_pdf(&[TEXT_CONTENT]));

        let material = extract(&path, DocumentFormat::Pdf).expect("提取 PDF 失败");

        assert_eq!(material.format, DocumentFormat::Pdf);
        assert_eq!(material.texts.len(), 1);
        assert_eq!(material.texts[0].index, 0);
        assert_eq!(material.texts[0].label.as_deref(), Some("第 1 页"));
        assert!(
            material.texts[0].text.contains("Hello PDF"),
            "{:?}",
            material.texts[0].text
        );

        assert_eq!(material.images.len(), 1);
        let image = &material.images[0];
        assert_eq!(image.id, "img-1");
        assert_eq!(image.section_index, Some(0));
        assert_eq!(image.file_name, "page-1.png");
        assert_eq!(image.mime_type, "image/png");
        assert!(image.bytes.starts_with(b"\x89PNG"), "不是 PNG 字节");

        assert!(material.warnings.is_empty(), "{:?}", material.warnings);
    }

    #[test]
    fn pdf_without_text_warns_about_scan() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = write_pdf(&dir, "scan.pdf", &build_pdf(&[GRAPHICS_CONTENT]));

        let material = extract(&path, DocumentFormat::Pdf).expect("提取 PDF 失败");

        assert!(
            material.texts.iter().all(|section| section.text.is_empty()),
            "{:?}",
            material.texts
        );
        assert!(
            material
                .warnings
                .iter()
                .any(|warning| warning.contains("扫描件")),
            "{:?}",
            material.warnings
        );
        assert_eq!(material.images.len(), 1);
        assert!(material.images[0].bytes.starts_with(b"\x89PNG"));
    }

    #[test]
    fn corrupt_bytes_return_document_error() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = write_pdf(&dir, "broken.pdf", b"this is not a pdf file");

        let error = extract(&path, DocumentFormat::Pdf).expect_err("损坏 PDF 应报错");
        assert!(matches!(error, AppError::Document(_)), "{error}");
    }

    #[test]
    fn renders_only_up_to_page_limit_with_warning() {
        let mut warnings = Vec::new();
        let pdf = Pdf::new(build_pdf(&[TEXT_CONTENT, TEXT_CONTENT])).expect("解析测试 PDF 失败");

        let images = render_page_images(&pdf, 1, &mut warnings).expect("渲染失败");

        assert_eq!(images.len(), 1);
        assert_eq!(images[0].section_index, Some(0));
        assert!(
            warnings
                .iter()
                .any(|warning| warning.contains("仅渲染前 1 页")),
            "{warnings:?}"
        );
    }

    #[test]
    fn unsupported_encoding_is_mapped_to_readable_chinese_error() {
        // 真实中文 PDF 会触发 pdf-extract 内部 panic（如 UniGB-UTF16-H）。
        // 这里直接构造同样的 panic 载荷，验证防护层把英文 panic 变成中文建议。
        let payload: Box<dyn std::any::Any + Send> =
            Box::new(String::from("unsupported encoding UniGB-UTF16-H"));
        let message = unsupported_pdf_encoding_message(&payload);

        assert!(message.contains("UniGB-UTF16-H"), "{message}");
        assert!(message.contains("暂不支持的中文编码"), "{message}");
        assert!(message.contains("PDF/A") || message.contains("docx"), "{message}");
        assert!(!message.contains("内部错误"), "{message}");
    }

    #[test]
    fn unknown_panic_payload_still_returns_document_style_hint() {
        let payload: Box<dyn std::any::Any + Send> = Box::new(42u32);
        let message = unsupported_pdf_encoding_message(&payload);
        assert!(message.contains("另存为 PDF/A"), "{message}");
        assert!(!message.contains("未知原因") || message.contains("PDF/A"), "{message}");
    }

    #[test]
    fn extract_encoding_name_from_panic_message() {
        assert_eq!(
            extract_unsupported_encoding("unsupported encoding UniGB-UTF16-H"),
            Some("UniGB-UTF16-H")
        );
        assert_eq!(
            extract_unsupported_encoding("thread panicked: unsupported encoding UniJIS-UCS2-H at ..."),
            Some("UniJIS-UCS2-H")
        );
        assert_eq!(extract_unsupported_encoding("something else"), None);
    }
}
