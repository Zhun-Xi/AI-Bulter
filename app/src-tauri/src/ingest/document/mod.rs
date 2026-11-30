//! 文档素材提取：按扩展名分派到各格式解析器，统一返回文本 sections 与图片。
//!
//! 提取结果是只读派生数据：原文件始终是唯一权威依据，本模块只读不写，
//! 既不修改原文件，也不产生缓存文件或数据库记录。

mod docx;
mod legacy;
mod ooxml;
mod pdf;
mod pptx;
mod spreadsheet;

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};

/// 单个文件的大小上限（200 MB），超过直接报错。
pub const MAX_FILE_BYTES: u64 = 200 * 1024 * 1024;
/// 压缩包内单个条目的解压上限（50 MB），超过跳过并写 warning。
pub const MAX_ZIP_ENTRY_BYTES: u64 = 50 * 1024 * 1024;
/// 单次提取的累计解压上限（500 MB），超过视为压缩炸弹并报错。
pub const MAX_ZIP_TOTAL_BYTES: u64 = 500 * 1024 * 1024;
/// 单次提取保留的图片数量上限，超出的图片跳过并写 warning。
pub const MAX_IMAGES: usize = 200;
/// 单张图片的字节上限（20 MB），超过跳过并写 warning。
pub const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
/// PDF 渲染页面数上限，超出部分只提取文本、不再渲染。
pub const MAX_PDF_PAGES_RENDERED: usize = 100;

/// 支持提取的文档格式，与实际解析器一一对应。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DocumentFormat {
    Docx,
    Doc,
    Pptx,
    Ppt,
    Xlsx,
    Xls,
    Ods,
    Pdf,
}

/// 文档中的一段文本。Word 全文为一节，表格按 sheet、PPT/PDF 按页各一节。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentTextSection {
    pub index: usize,
    /// 如 "Sheet1" / "幻灯片 1" / "第 1 页"；Word 正文为 `None`。
    pub label: Option<String>,
    pub text: String,
}

/// 文档中的一张图片，保留原始字节与 MIME，供后续多模态使用。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentImage {
    /// 文档内唯一且稳定，形如 "img-1"。
    pub id: String,
    /// 所属 section（PPT 为幻灯片序号、PDF 为页码）；无法归属时为 `None`。
    pub section_index: Option<usize>,
    /// 压缩包内路径，PDF 页面图为 "page-1.png"。
    pub file_name: String,
    pub mime_type: String,
    pub bytes: Vec<u8>,
}

/// 一次提取的完整结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentMaterial {
    pub source_path: String,
    pub format: DocumentFormat,
    pub texts: Vec<DocumentTextSection>,
    pub images: Vec<DocumentImage>,
    pub warnings: Vec<String>,
}

/// 按扩展名（大小写不敏感）提取文档。
///
/// 这是模块唯一公开入口：PDF 渲染、LibreOffice 转换与解压都是同步重活，
/// 直接在 tokio worker 上执行会阻塞运行时，因此统一丢到阻塞线程池。
///
/// 各解析器内部的 panic 已在各自入口用 `catch_unwind` 转成 `Document` 错误；
/// 这里的兜底只处理「还没被拦下的」panic，同样归为文档错误而非内部错误，
/// 避免用户看到「内部错误」这类无法处置的措辞。
pub async fn extract_document(path: &Path) -> AppResult<DocumentMaterial> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || extract_document_blocking(&path))
        .await
        .map_err(|err| {
            AppError::Document(format!(
                "文档解析中断：该文件可能使用了暂不支持的编码或结构，请另存为 PDF/A 或换用 docx 后重试（{err}）"
            ))
        })?
}

/// 同步实现，只在阻塞线程池内部与单元测试中使用，不得从异步上下文直接调用。
pub(crate) fn extract_document_blocking(path: &Path) -> AppResult<DocumentMaterial> {
    // 先探测文件是否存在、是否为普通文件，让「不存在 / 目录」优先于格式判断；
    // 再做格式分派，最后校验空文件与体积。已存在的空 .txt 仍会报格式错误。
    let metadata = std::fs::metadata(path).map_err(|err| match err.kind() {
        std::io::ErrorKind::NotFound => {
            AppError::Document(format!("文件不存在: {}", path.display()))
        }
        _ => AppError::Document(format!("无法读取文件信息（{}）: {err}", path.display())),
    })?;
    if !metadata.is_file() {
        return Err(AppError::Document(format!(
            "不是普通文件: {}",
            path.display()
        )));
    }

    let format = match get_file_extension(path).as_str() {
        "docx" => DocumentFormat::Docx,
        "pptx" => DocumentFormat::Pptx,
        "xlsx" => DocumentFormat::Xlsx,
        // .xls 由 calamine 直接读取，不需要经由 LibreOffice 转换。
        "xls" => DocumentFormat::Xls,
        "ods" => DocumentFormat::Ods,
        "pdf" => DocumentFormat::Pdf,
        "doc" => DocumentFormat::Doc,
        "ppt" => DocumentFormat::Ppt,
        "" => {
            return Err(AppError::Document(format!(
                "不支持的文档格式（无扩展名）: {}",
                path.display()
            )));
        }
        other => return Err(AppError::Document(format!("不支持的文档格式: .{other}"))),
    };

    if metadata.len() == 0 {
        return Err(AppError::Document(format!("文件为空: {}", path.display())));
    }
    if metadata.len() > MAX_FILE_BYTES {
        return Err(AppError::Document(format!(
            "文件超过 {} MB 上限（实际约 {} MB）: {}",
            MAX_FILE_BYTES / 1024 / 1024,
            metadata.len() / 1024 / 1024,
            path.display()
        )));
    }

    match format {
        DocumentFormat::Docx => docx::extract(path, format),
        DocumentFormat::Pptx => pptx::extract(path, format),
        DocumentFormat::Xlsx | DocumentFormat::Xls | DocumentFormat::Ods => {
            spreadsheet::extract(path, format)
        }
        DocumentFormat::Pdf => pdf::extract(path, format),
        DocumentFormat::Doc | DocumentFormat::Ppt => legacy::extract(path, format),
    }
}

fn get_file_extension(path: &Path) -> String {
    path.extension()
        .map(|ext| ext.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use tempfile::TempDir;

    use super::*;

    fn write_file(dir: &TempDir, name: &str, bytes: &[u8]) -> PathBuf {
        let path = dir.path().join(name);
        std::fs::write(&path, bytes).expect("写入测试文件失败");
        path
    }

    /// 从真实夹具复制一份到临时目录，用于验证按扩展名分派。
    fn copy_fixture(dir: &TempDir, fixture_name: &str, target_name: &str) -> PathBuf {
        let bytes = std::fs::read(test_fixture_path(fixture_name)).expect("读取测试夹具失败");
        write_file(dir, target_name, &bytes)
    }

    fn test_fixture_path(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests")
            .join("fixtures")
            .join(name)
    }

    fn error_message(path: &Path) -> String {
        extract_document_blocking(path)
            .expect_err("该用例应当失败")
            .to_string()
    }

    #[test]
    fn extension_is_case_insensitive() {
        let dir = TempDir::new().expect("创建临时目录失败");
        for name in ["a.PDF", "a.Pdf", "a.pdf"] {
            let path = copy_fixture(&dir, "sample.pdf", name);
            let material = extract_document_blocking(&path).expect("大写扩展名的 PDF 应当解析成功");
            assert_eq!(
                material.format,
                DocumentFormat::Pdf,
                "{name} 未进入 pdf 分支"
            );
        }

        let path = copy_fixture(&dir, "sample.docx", "b.DOCX");
        let material = extract_document_blocking(&path).expect("大写扩展名的 docx 应当解析成功");
        assert_eq!(material.format, DocumentFormat::Docx);
        assert!(
            material
                .texts
                .iter()
                .any(|section| section.text.contains("第一段中文正文")),
            "{:?}",
            material.texts
        );
    }

    #[test]
    fn unsupported_extension_reports_readable_error() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let message = error_message(&write_file(&dir, "note.txt", b"hello"));
        assert!(message.contains("不支持的文档格式: .txt"), "{message}");
    }

    #[test]
    fn empty_unsupported_extension_still_reports_extension() {
        let dir = TempDir::new().expect("创建临时目录失败");
        // 扩展名与空文件同时不满足时，格式错误优先，确保错误信息含扩展名。
        let message = error_message(&write_file(&dir, "empty.txt", b""));
        assert!(message.contains("不支持的文档格式: .txt"), "{message}");
        assert!(!message.contains("文件为空"), "{message}");
    }

    #[test]
    fn directory_without_extension_reports_not_regular_file() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = dir.path().join("folder");
        std::fs::create_dir(&path).expect("创建子目录失败");

        let message = error_message(&path);
        assert!(message.contains("不是普通文件"), "{message}");
        assert!(!message.contains("不支持的文档格式"), "{message}");
    }

    #[test]
    fn missing_unsupported_extension_reports_missing_file() {
        // 文件不存在时优先报「文件不存在」，而不是格式不支持。
        let message = error_message(Path::new("no-such-note.txt"));
        assert!(message.contains("文件不存在"), "{message}");
        assert!(!message.contains("不支持的文档格式"), "{message}");
    }

    #[test]
    fn missing_file_reports_readable_error() {
        let message = error_message(Path::new("no-such-document.docx"));
        assert!(message.contains("文件不存在"), "{message}");
        assert!(!message.contains("os error"), "{message}");
    }

    #[test]
    fn empty_file_reports_readable_error() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let message = error_message(&write_file(&dir, "empty.docx", b""));
        assert!(message.contains("文件为空"), "{message}");
    }

    #[test]
    fn xls_uses_spreadsheet_parser() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let message = error_message(&write_file(&dir, "book.xls", b"\xD0\xCF\x11\xE0"));
        // .xls 交给 calamine 直接读取，错误应来自表格解析器而不是 LibreOffice 转换。
        assert!(
            message.contains("无法打开表格文件"),
            "未进入表格解析分支: {message}"
        );
        assert!(!message.contains("LibreOffice"), "{message}");
    }

    #[test]
    fn doc_and_ppt_use_legacy_parser() {
        let dir = TempDir::new().expect("创建临时目录失败");
        for name in ["old.doc", "old.ppt"] {
            let message = error_message(&write_file(&dir, name, b"\xD0\xCF\x11\xE0"));
            // 无论本机是否安装 LibreOffice，错误都应来自老格式转换路径。
            assert!(message.contains("LibreOffice"), "{name}: {message}");
        }
    }
}
