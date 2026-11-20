//! xlsx / xls / ods 表格文本与图片提取。
//!
//! 单元格由 `calamine` 读取，按「行」拼成带行号、制表符分隔的文本；
//! xlsx / ods 额外从压缩包内抽取图片，xls 仅有文本。

use std::path::Path;

use calamine::{open_workbook_auto, Data, Range, Reader};

use super::ooxml::{collect_images, ZipReader};
use super::{DocumentFormat, DocumentImage, DocumentMaterial, DocumentTextSection};
use crate::error::{AppError, AppResult};

pub(crate) fn extract(path: &Path, format: DocumentFormat) -> AppResult<DocumentMaterial> {
    let mut workbook = open_workbook_auto(path).map_err(|err| {
        AppError::Document(format!("无法打开表格文件（{}）: {err}", path.display()))
    })?;

    let mut warnings = Vec::new();
    let mut texts = Vec::new();
    for (index, sheet_name) in workbook.sheet_names().into_iter().enumerate() {
        let sheet_range = workbook.worksheet_range(&sheet_name).map_err(|err| {
            AppError::Document(format!("读取工作表「{sheet_name}」失败: {err}"))
        })?;
        let text = format_sheet_text(&sheet_range);
        if text.is_empty() {
            warnings.push(format!("工作表 {sheet_name} 没有内容"));
        }
        texts.push(DocumentTextSection {
            index,
            label: Some(sheet_name),
            text,
        });
    }

    let images = extract_images(path, format, &mut warnings)?;

    Ok(DocumentMaterial {
        source_path: path.to_string_lossy().into_owned(),
        format,
        texts,
        images,
        warnings,
    })
}

/// 把工作表拼成逐行文本：非空行输出 `行 N: 单元格…`，全空行跳过。
///
/// 行号按工作表绝对行号从 1 开始（range 起点可能不是 A1）；
/// 行内保留空列，去掉行尾连续空单元格。
fn format_sheet_text(range: &Range<Data>) -> String {
    let first_row_number = range.start().map(|(row, _)| row).unwrap_or(0) as usize + 1;
    let mut lines = Vec::new();
    for (offset, row) in range.rows().enumerate() {
        let cells: Vec<String> = row.iter().map(ToString::to_string).collect();
        let Some(last_content_index) = cells.iter().rposition(|cell| !cell.is_empty()) else {
            continue;
        };
        let content = cells[..=last_content_index].join("\t");
        lines.push(format!("行 {}: {content}", first_row_number + offset));
    }
    lines.join("\n")
}

/// 按格式从压缩包内抽取图片；xls 没有可读的 zip 结构，直接返回空。
fn extract_images(
    path: &Path,
    format: DocumentFormat,
    warnings: &mut Vec<String>,
) -> AppResult<Vec<DocumentImage>> {
    let prefix = match format {
        DocumentFormat::Xlsx => "xl/media/",
        DocumentFormat::Ods => "Pictures/",
        _ => return Ok(Vec::new()),
    };
    let mut reader = ZipReader::open(path)?;
    let images = collect_images(&mut reader, prefix, None)?;
    warnings.extend(reader.warnings().iter().cloned());
    Ok(images)
}

#[cfg(test)]
mod tests {
    use std::io::Write;
    use std::path::PathBuf;

    use tempfile::TempDir;

    use super::*;

    const WORKBOOK_RELS: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#;

    const WORKBOOK: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Alpha" sheetId="1" r:id="rId1"/>
    <sheet name="Beta" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>"#;

    const WORKBOOK_XML_RELS: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>"#;

    const CONTENT_TYPES: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"#;

    const SHEET_ONE: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>姓名</t></is></c>
      <c r="B1" t="inlineStr"><is><t>数量</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>苹果</t></is></c>
      <c r="B2"><v>3</v></c>
    </row>
  </sheetData>
</worksheet>"#;

    const SHEET_TWO: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>第二个表</t></is></c>
    </row>
  </sheetData>
</worksheet>"#;

    const ODS_MANIFEST: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">
  <manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"/>
</manifest:manifest>"#;

    const ODS_CONTENT: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<office:document-content
  xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
  xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
  xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"
  office:version="1.2">
  <office:body>
    <office:spreadsheet>
      <table:table table:name="数据">
        <table:table-row><table:table-cell office:value-type="string"><text:p>你好</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>世界</text:p></table:table-cell></table:table-row>
        <table:table-row><table:table-cell office:value-type="string"><text:p>第三行</text:p></table:table-cell></table:table-row>
      </table:table>
    </office:spreadsheet>
  </office:body>
</office:document-content>"#;

    fn create_zip(dir: &TempDir, name: &str, entries: &[(&str, &[u8])]) -> PathBuf {
        let path = dir.path().join(name);
        let file = std::fs::File::create(&path).expect("创建 zip 文件失败");
        let mut writer = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default();
        for (entry_name, bytes) in entries {
            writer
                .start_file(*entry_name, options)
                .expect("写入 zip 条目失败");
            writer.write_all(bytes).expect("写入 zip 内容失败");
        }
        writer.finish().expect("完成 zip 写入失败");
        path
    }

    fn create_xlsx(dir: &TempDir) -> PathBuf {
        create_zip(
            dir,
            "book.xlsx",
            &[
                ("[Content_Types].xml", CONTENT_TYPES.as_bytes()),
                ("_rels/.rels", WORKBOOK_RELS.as_bytes()),
                ("xl/workbook.xml", WORKBOOK.as_bytes()),
                ("xl/_rels/workbook.xml.rels", WORKBOOK_XML_RELS.as_bytes()),
                ("xl/worksheets/sheet1.xml", SHEET_ONE.as_bytes()),
                ("xl/worksheets/sheet2.xml", SHEET_TWO.as_bytes()),
            ],
        )
    }

    #[test]
    fn xlsx_reads_every_sheet_in_workbook_order() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = create_xlsx(&dir);

        let material = extract(&path, DocumentFormat::Xlsx).expect("提取 xlsx 失败");
        assert_eq!(material.format, DocumentFormat::Xlsx);
        assert_eq!(material.texts.len(), 2);
        assert!(material.images.is_empty());
        assert!(material.warnings.is_empty(), "{:?}", material.warnings);

        assert_eq!(material.texts[0].index, 0);
        assert_eq!(material.texts[0].label.as_deref(), Some("Alpha"));
        assert!(
            material.texts[0].text.contains("行 1:"),
            "{}",
            material.texts[0].text
        );
        assert!(material.texts[0].text.contains("姓名"));
        assert!(material.texts[0].text.contains("苹果"));
        assert_eq!(
            material.texts[0].text,
            "行 1: 姓名\t数量\n行 2: 苹果\t3"
        );

        assert_eq!(material.texts[1].index, 1);
        assert_eq!(material.texts[1].label.as_deref(), Some("Beta"));
        assert_eq!(material.texts[1].text, "行 1: 第二个表");
    }

    #[test]
    fn xlsx_keeps_inner_empty_cells_and_trims_trailing_ones() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let sheet = r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>首列</t></is></c>
      <c r="C1" t="inlineStr"><is><t>第三列</t></is></c>
      <c r="D1" t="inlineStr"><is><t>尾列</t></is></c>
    </row>
    <row r="2"/>
    <row r="3">
      <c r="B3" t="inlineStr"><is><t>只此一格</t></is></c>
    </row>
  </sheetData>
</worksheet>"#;
        let path = create_zip(
            &dir,
            "book.xlsx",
            &[
                ("[Content_Types].xml", CONTENT_TYPES.as_bytes()),
                ("_rels/.rels", WORKBOOK_RELS.as_bytes()),
                ("xl/workbook.xml", WORKBOOK.as_bytes()),
                ("xl/_rels/workbook.xml.rels", WORKBOOK_XML_RELS.as_bytes()),
                ("xl/worksheets/sheet1.xml", sheet.as_bytes()),
                ("xl/worksheets/sheet2.xml", SHEET_TWO.as_bytes()),
            ],
        );

        let material = extract(&path, DocumentFormat::Xlsx).expect("提取 xlsx 失败");
        assert_eq!(
            material.texts[0].text,
            "行 1: 首列\t\t第三列\t尾列\n行 3: \t只此一格"
        );
    }

    #[test]
    fn ods_reads_cells_from_content_xml() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = create_zip(
            &dir,
            "book.ods",
            &[
                (
                    "mimetype",
                    b"application/vnd.oasis.opendocument.spreadsheet",
                ),
                ("META-INF/manifest.xml", ODS_MANIFEST.as_bytes()),
                ("content.xml", ODS_CONTENT.as_bytes()),
            ],
        );

        let material = extract(&path, DocumentFormat::Ods).expect("提取 ods 失败");
        assert_eq!(material.format, DocumentFormat::Ods);
        assert_eq!(material.texts.len(), 1);
        assert_eq!(material.texts[0].label.as_deref(), Some("数据"));
        assert_eq!(material.texts[0].text, "行 1: 你好\t世界\n行 2: 第三行");
        assert!(material.images.is_empty());
        assert!(material.warnings.is_empty(), "{:?}", material.warnings);
    }

    #[test]
    fn empty_sheet_returns_empty_text_with_warning() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let empty_sheet = r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData/>
</worksheet>"#;
        let path = create_zip(
            &dir,
            "book.xlsx",
            &[
                ("[Content_Types].xml", CONTENT_TYPES.as_bytes()),
                ("_rels/.rels", WORKBOOK_RELS.as_bytes()),
                ("xl/workbook.xml", WORKBOOK.as_bytes()),
                ("xl/_rels/workbook.xml.rels", WORKBOOK_XML_RELS.as_bytes()),
                ("xl/worksheets/sheet1.xml", empty_sheet.as_bytes()),
                ("xl/worksheets/sheet2.xml", SHEET_TWO.as_bytes()),
            ],
        );

        let material = extract(&path, DocumentFormat::Xlsx).expect("提取 xlsx 失败");
        assert_eq!(material.texts.len(), 2);
        assert_eq!(material.texts[0].text, "");
        assert!(
            material
                .warnings
                .iter()
                .any(|warning| warning.contains("工作表 Alpha 没有内容")),
            "{:?}",
            material.warnings
        );
    }

    #[test]
    fn corrupted_file_returns_document_error() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = dir.path().join("broken.xlsx");
        std::fs::write(&path, b"definitely not a zip archive").expect("写入损坏文件失败");

        let error = extract(&path, DocumentFormat::Xlsx).expect_err("损坏文件应当失败");
        assert!(matches!(error, AppError::Document(_)), "{error}");
    }

    #[test]
    fn xls_never_tries_to_extract_images_from_zip() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = dir.path().join("broken.xls");
        std::fs::write(&path, b"not an ole file").expect("写入损坏文件失败");

        let error = extract(&path, DocumentFormat::Xls).expect_err("损坏文件应当失败");
        assert!(matches!(error, AppError::Document(_)), "{error}");
    }
}
