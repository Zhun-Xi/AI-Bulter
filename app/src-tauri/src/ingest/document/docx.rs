//! docx 文本与图片提取：读取 `word/document.xml`，按段落、表格与修订标记组织文本，
//! 并抽取 `word/media/*` 原始图片。

use std::path::Path;

use quick_xml::escape::resolve_predefined_entity;
use quick_xml::events::{BytesRef, Event};

use super::ooxml::{self, ZipReader};
use super::{DocumentFormat, DocumentMaterial, DocumentTextSection};
use crate::error::{AppError, AppResult};

/// 正文 XML 在包内的固定路径。
const DOCUMENT_XML_PATH: &str = "word/document.xml";
/// 图片在包内的固定目录前缀。
const MEDIA_PREFIX: &str = "word/media/";
/// 未提取到任何文本时的提示。
const EMPTY_TEXT_WARNING: &str = "文档未提取到文本";

/// 提取 docx：正文作为唯一 section（`index = 0`、无 label），图片归属该 section。
pub(crate) fn extract(path: &Path, format: DocumentFormat) -> AppResult<DocumentMaterial> {
    let mut reader = ZipReader::open(path)?;
    let document_xml = reader.read_entry(DOCUMENT_XML_PATH)?.ok_or_else(|| {
        AppError::Document(format!("docx 缺少正文 {DOCUMENT_XML_PATH}"))
    })?;

    let text = normalize_text(&extract_body_text(&document_xml)?);
    let images = ooxml::collect_images(&mut reader, MEDIA_PREFIX, Some(0))?;

    let mut warnings = reader.warnings().to_vec();
    if text.is_empty() {
        warnings.push(EMPTY_TEXT_WARNING.to_string());
    }

    Ok(DocumentMaterial {
        source_path: path.display().to_string(),
        format,
        texts: vec![DocumentTextSection {
            index: 0,
            label: None,
            text,
        }],
        images,
        warnings,
    })
}

/// 按 local name 解析正文事件流，忽略命名空间前缀。
fn extract_body_text(xml: &[u8]) -> AppResult<String> {
    let mut reader = quick_xml::Reader::from_reader(xml);
    let mut text = String::new();
    let mut text_depth = 0usize;
    let mut deleted_depth = 0usize;
    let mut started_element_count = 0usize;
    let mut open_element_count = 0usize;

    loop {
        let event = reader
            .read_event()
            .map_err(|err| ooxml::xml_parse_error(DOCUMENT_XML_PATH, err))?;
        match event {
            Event::Start(start) => {
                started_element_count += 1;
                open_element_count += 1;
                match start.local_name().as_ref() {
                    "t" => text_depth += 1,
                    "delText" => deleted_depth += 1,
                    "tab" => push_visible(&mut text, "\t", deleted_depth),
                    "br" | "cr" => push_visible(&mut text, "\n", deleted_depth),
                    _ => {}
                }
            }
            Event::Empty(empty) => {
                started_element_count += 1;
                match empty.local_name().as_ref() {
                    "tab" => push_visible(&mut text, "\t", deleted_depth),
                    "br" | "cr" => push_visible(&mut text, "\n", deleted_depth),
                    _ => {}
                }
            }
            Event::End(end) => {
                open_element_count = open_element_count.saturating_sub(1);
                match end.local_name().as_ref() {
                    "t" => text_depth = text_depth.saturating_sub(1),
                    "delText" => deleted_depth = deleted_depth.saturating_sub(1),
                    // 单元格内段落结尾会留下换行，先去掉再补制表符，保证单元格以 \t 相连。
                    "tc" => {
                        trim_trailing_newlines(&mut text);
                        text.push('\t');
                    }
                    "tr" | "p" => text.push('\n'),
                    _ => {}
                }
            }
            Event::Text(value) => {
                if text_depth > 0 && deleted_depth == 0 {
                    text.push_str(value.as_ref());
                }
            }
            Event::CData(value) => {
                if text_depth > 0 && deleted_depth == 0 {
                    text.push_str(value.as_ref());
                }
            }
            Event::GeneralRef(reference) => {
                if text_depth > 0 && deleted_depth == 0 {
                    push_reference(&mut text, &reference);
                }
            }
            Event::Eof => {
                ooxml::ensure_xml_complete(
                    started_element_count,
                    open_element_count,
                    DOCUMENT_XML_PATH,
                )?;
                break;
            }
            _ => {}
        }
    }
    Ok(text)
}

/// 删除修订内的标记不进入正文，故删除深度非零时丢弃。
fn push_visible(text: &mut String, value: &str, deleted_depth: usize) {
    if deleted_depth == 0 {
        text.push_str(value);
    }
}

fn trim_trailing_newlines(text: &mut String) {
    let len = text.trim_end_matches('\n').len();
    text.truncate(len);
}

/// 还原实体引用：先解析字符引用，再查预定义实体，未知实体原样保留。
fn push_reference(text: &mut String, reference: &BytesRef<'_>) {
    if let Ok(Some(ch)) = reference.resolve_char_ref() {
        text.push(ch);
        return;
    }
    let name: &str = reference.as_ref();
    match resolve_predefined_entity(name) {
        Some(value) => text.push_str(value),
        None => {
            text.push('&');
            text.push_str(name);
            text.push(';');
        }
    }
}

/// 清理文本：逐行去尾部空白，压缩 3 个以上连续换行为 2 个，整体 trim。
fn normalize_text(raw: &str) -> String {
    let joined = raw
        .split('\n')
        .map(|line| line.trim_end())
        .collect::<Vec<_>>()
        .join("\n");
    collapse_blank_lines(&joined).trim().to_string()
}

fn collapse_blank_lines(text: &str) -> String {
    let mut result = String::with_capacity(text.len());
    let mut newline_run = 0usize;
    for ch in text.chars() {
        if ch == '\n' {
            newline_run += 1;
            if newline_run <= 2 {
                result.push(ch);
            }
        } else {
            newline_run = 0;
            result.push(ch);
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use std::fs::File;
    use std::io::Write;
    use std::path::PathBuf;

    use tempfile::TempDir;

    use super::*;

    const BODY_WITH_TABLE: &[u8] = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>第一段</w:t></w:r><w:r><w:delText>已删除</w:delText></w:r></w:p>
    <w:p><w:r><w:t>第二段</w:t><w:tab/><w:t>跳格</w:t><w:br/><w:t>换行</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>单元格A1</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>单元格B1</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>单元格A2</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>单元格B2</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>"#
        .as_bytes();

    fn create_docx(dir: &TempDir, entries: &[(&str, &[u8])]) -> PathBuf {
        let path = dir.path().join("sample.docx");
        let file = File::create(&path).expect("创建 docx 失败");
        let mut writer = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default();
        for (name, bytes) in entries {
            writer.start_file(*name, options).expect("写入 zip 条目失败");
            writer.write_all(bytes).expect("写入 zip 内容失败");
        }
        writer.finish().expect("完成 zip 写入失败");
        path
    }

    #[test]
    fn extracts_paragraphs_table_and_image() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let image_bytes: &[u8] = b"\x89PNG\r\n\x1a\n";
        let path = create_docx(
            &dir,
            &[
                ("word/document.xml", BODY_WITH_TABLE),
                ("word/media/image1.png", image_bytes),
            ],
        );

        let material = extract(&path, DocumentFormat::Docx).expect("提取 docx 失败");

        assert_eq!(material.format, DocumentFormat::Docx);
        assert_eq!(material.texts.len(), 1);
        let section = &material.texts[0];
        assert_eq!(section.index, 0);
        assert_eq!(section.label, None);
        assert_eq!(
            section.text,
            "第一段\n第二段\t跳格\n换行\n单元格A1\t单元格B1\n单元格A2\t单元格B2"
        );
        assert!(!section.text.contains("已删除"));

        assert_eq!(material.images.len(), 1);
        let image = &material.images[0];
        assert_eq!(image.id, "img-1");
        assert_eq!(image.section_index, Some(0));
        assert_eq!(image.file_name, "word/media/image1.png");
        assert_eq!(image.mime_type, "image/png");
        assert_eq!(image.bytes, image_bytes);
        assert!(material.warnings.is_empty());
    }

    #[test]
    fn corrupt_zip_returns_document_error() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = dir.path().join("broken.docx");
        std::fs::write(&path, b"not a zip").expect("写入损坏文件失败");

        let error = extract(&path, DocumentFormat::Docx).expect_err("损坏 zip 应报错");
        assert!(matches!(error, AppError::Document(_)), "{error}");
    }

    #[test]
    fn missing_document_xml_returns_document_error() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = create_docx(&dir, &[("[Content_Types].xml", b"<Types/>")]);

        let error = extract(&path, DocumentFormat::Docx).expect_err("缺少正文应报错");
        assert!(matches!(error, AppError::Document(_)), "{error}");
        assert!(error.to_string().contains(DOCUMENT_XML_PATH), "{error}");
    }

    #[test]
    fn truncated_document_xml_returns_document_error() {
        let dir = TempDir::new().expect("创建临时目录失败");
        // 模拟文件在 `<w:t>abc` 处被截断：quick-xml 只会返回 Eof，必须由解析器识别未闭合元素。
        let truncated = br#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>abc"#;
        let path = create_docx(&dir, &[("word/document.xml", truncated)]);

        let error = extract(&path, DocumentFormat::Docx).expect_err("截断的正文不应被当成成功");
        assert!(matches!(error, AppError::Document(_)), "{error}");
        assert!(error.to_string().contains("不完整"), "{error}");
    }

    #[test]
    fn xml_declaration_only_returns_document_error() {
        let dir = TempDir::new().expect("创建临时目录失败");
        // 只有 XML 声明、没有根元素：不能当成「合法的空正文」。
        let truncated = br#"<?xml version="1.0" encoding="UTF-8"?>"#;
        let path = create_docx(&dir, &[("word/document.xml", truncated)]);

        let error = extract(&path, DocumentFormat::Docx).expect_err("缺少根元素应报错");
        assert!(matches!(error, AppError::Document(_)), "{error}");
        assert!(error.to_string().contains("缺少根元素"), "{error}");
    }

    #[test]
    fn self_closing_empty_document_is_valid() {
        let dir = TempDir::new().expect("创建临时目录失败");
        // 根元素存在但没有文本节点：属于合法空正文，只写 warning 不报错。
        let body = br#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>"#;
        let path = create_docx(&dir, &[("word/document.xml", body)]);

        let material = extract(&path, DocumentFormat::Docx).expect("空正文应当解析成功");
        assert!(material.texts[0].text.is_empty());
        assert!(
            material
                .warnings
                .iter()
                .any(|warning| warning.contains(EMPTY_TEXT_WARNING)),
            "{:?}",
            material.warnings
        );
    }

    #[test]
    fn empty_body_warns_about_no_text() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let body = br#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>"#;
        let path = create_docx(&dir, &[("word/document.xml", body)]);

        let material = extract(&path, DocumentFormat::Docx).expect("提取 docx 失败");
        assert_eq!(material.texts.len(), 1);
        assert!(material.texts[0].text.is_empty());
        assert!(material.images.is_empty());
        assert!(
            material
                .warnings
                .iter()
                .any(|warning| warning.contains(EMPTY_TEXT_WARNING)),
            "{:?}",
            material.warnings
        );
    }
}
