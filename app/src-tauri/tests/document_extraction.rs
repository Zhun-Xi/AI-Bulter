//! 真实夹具矩阵集成测试：用 `tests/fixtures/` 下的真实文档验证各格式的提取结果。
//!
//! 夹具由本机 Python（python-docx / python-pptx / openpyxl / matplotlib / zipfile）生成，
//! 对应 tasks.md Task 8。所有用例只读夹具，不得修改原文件。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use app_lib::error::AppError;
use app_lib::ingest::document::{DocumentFormat, DocumentMaterial, extract_document};
use tempfile::TempDir;

/// 全部真实夹具的文件名。
const FIXTURE_NAMES: &[&str] = &[
    "sample.docx",
    "sample.pptx",
    "sample.xlsx",
    "sample.ods",
    "sample.pdf",
    "scanned.pdf",
];

fn fixture_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
}

fn fixture_path(name: &str) -> PathBuf {
    fixture_dir().join(name)
}

async fn extract_fixture(name: &str) -> DocumentMaterial {
    extract_document(&fixture_path(name))
        .await
        .unwrap_or_else(|err| panic!("提取 {name} 失败: {err}"))
}

fn list_fixture_names() -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(fixture_dir())
        .expect("读取夹具目录失败")
        .map(|entry| {
            entry
                .expect("读取夹具目录项失败")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    names.sort();
    names
}

/// 记录夹具的（长度，修改时间），用于验证提取前后原文件未被改动。
fn snapshot_fixture_files() -> BTreeMap<String, (u64, SystemTime)> {
    let mut snapshot = BTreeMap::new();
    for name in list_fixture_names() {
        let metadata = std::fs::metadata(fixture_path(&name)).expect("读取夹具元数据失败");
        snapshot.insert(
            name,
            (
                metadata.len(),
                metadata.modified().expect("读取夹具修改时间失败"),
            ),
        );
    }
    snapshot
}

#[tokio::test]
async fn docx_extracts_paragraphs_table_and_image() {
    let material = extract_fixture("sample.docx").await;

    assert_eq!(material.format, DocumentFormat::Docx);
    assert_eq!(material.texts.len(), 1, "{:?}", material.texts);
    let section = &material.texts[0];
    assert_eq!(section.index, 0);
    assert_eq!(section.label, None);
    assert!(
        section.text.contains("第一段中文正文"),
        "缺少中文关键词: {}",
        section.text
    );
    assert!(
        section.text.contains("English text for keyword matching"),
        "缺少英文关键词: {}",
        section.text
    );
    // 表格单元格以制表符分隔。
    assert!(
        section.text.contains("姓名\t年龄"),
        "表格未按制表符组织: {}",
        section.text
    );
    assert!(section.text.contains("张三\t30"), "{}", section.text);

    assert!(!material.images.is_empty(), "docx 未提取到图片");
    let image = &material.images[0];
    assert_eq!(image.mime_type, "image/png");
    assert!(image.bytes.starts_with(b"\x89PNG"), "图片不是 PNG 字节");
    assert_eq!(image.section_index, Some(0));
    assert!(material.warnings.is_empty(), "{:?}", material.warnings);
}

#[tokio::test]
async fn pptx_extracts_two_slides_and_section_image() {
    let material = extract_fixture("sample.pptx").await;

    assert_eq!(material.format, DocumentFormat::Pptx);
    assert_eq!(material.texts.len(), 2, "{:?}", material.texts);
    assert_eq!(material.texts[0].label.as_deref(), Some("幻灯片 1"));
    assert_eq!(material.texts[1].label.as_deref(), Some("幻灯片 2"));
    assert!(
        material.texts[0].text.contains("文档提取"),
        "{}",
        material.texts[0].text
    );
    assert!(
        material.texts[0].text.contains("第一页正文内容"),
        "{}",
        material.texts[0].text
    );
    assert!(
        material.texts[1].text.contains("第二页纯文本"),
        "{}",
        material.texts[1].text
    );

    assert!(!material.images.is_empty(), "pptx 未提取到图片");
    assert_eq!(material.images[0].section_index, Some(0));
    assert_eq!(material.images[0].mime_type, "image/png");
    assert_eq!(material.images[0].file_name, "ppt/media/image1.png");
}

#[tokio::test]
async fn xlsx_extracts_sheets_and_cells() {
    let material = extract_fixture("sample.xlsx").await;

    assert_eq!(material.format, DocumentFormat::Xlsx);
    assert_eq!(material.texts.len(), 2, "{:?}", material.texts);
    let labels: Vec<&str> = material
        .texts
        .iter()
        .filter_map(|section| section.label.as_deref())
        .collect();
    assert!(labels.contains(&"人员"), "{labels:?}");
    assert!(labels.contains(&"项目"), "{labels:?}");

    let people = material
        .texts
        .iter()
        .find(|section| section.label.as_deref() == Some("人员"))
        .expect("缺少人员 sheet");
    assert!(
        people.text.contains("姓名\t年龄\t城市"),
        "{}",
        people.text
    );
    assert!(people.text.contains("张三\t30\t北京"), "{}", people.text);

    let projects = material
        .texts
        .iter()
        .find(|section| section.label.as_deref() == Some("项目"))
        .expect("缺少项目 sheet");
    assert!(
        projects.text.contains("AI-Bulter\t100000"),
        "{}",
        projects.text
    );

    assert_eq!(material.images.len(), 1, "{:?}", material.images);
    assert_eq!(material.images[0].file_name, "xl/media/image1.png");
    assert_eq!(material.images[0].mime_type, "image/png");
}

#[tokio::test]
async fn ods_extracts_tables() {
    let material = extract_fixture("sample.ods").await;

    assert_eq!(material.format, DocumentFormat::Ods);
    assert!(!material.texts.is_empty(), "ods 未解析出任何 section");
    let all_text: String = material
        .texts
        .iter()
        .map(|section| section.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(all_text.contains("姓名\t年龄"), "{all_text}");
    assert!(all_text.contains("张三\t30"), "{all_text}");
    assert!(all_text.contains("AI-Bulter 文档提取"), "{all_text}");
}

#[tokio::test]
async fn pdf_extracts_text_and_renders_png() {
    let material = extract_fixture("sample.pdf").await;

    assert_eq!(material.format, DocumentFormat::Pdf);
    assert_eq!(material.texts.len(), 1, "{:?}", material.texts);
    assert_eq!(material.texts[0].label.as_deref(), Some("第 1 页"));
    assert!(
        material.texts[0]
            .text
            .contains("AI-Bulter Document Extraction"),
        "{}",
        material.texts[0].text
    );

    assert!(!material.images.is_empty(), "PDF 未渲染页面图");
    let image = &material.images[0];
    assert!(image.bytes.starts_with(b"\x89PNG"), "页面图不是 PNG");
    assert_eq!(image.mime_type, "image/png");
    assert_eq!(image.section_index, Some(0));
    assert!(material.warnings.is_empty(), "{:?}", material.warnings);
}

#[tokio::test]
async fn scanned_pdf_returns_images_and_warning() {
    let material = extract_fixture("scanned.pdf").await;

    assert_eq!(material.format, DocumentFormat::Pdf);
    assert!(
        material
            .texts
            .iter()
            .all(|section| section.text.trim().is_empty()),
        "扫描件不应有文本: {:?}",
        material.texts
    );
    assert!(!material.images.is_empty(), "扫描件仍应返回页面图");
    assert!(material.images[0].bytes.starts_with(b"\x89PNG"));
    assert!(
        material
            .warnings
            .iter()
            .any(|warning| warning.contains("扫描件")),
        "{:?}",
        material.warnings
    );
}

#[tokio::test]
async fn unsupported_extension_returns_document_error() {
    let dir = TempDir::new().expect("创建临时目录失败");
    // .xyz 不在任何分派表里：保留「不支持格式」这条语义的覆盖。
    let path = dir.path().join("note.xyz");
    std::fs::write(&path, b"plain text").expect("写入临时文件失败");

    let error = extract_document(&path)
        .await
        .expect_err("不支持的扩展名应当失败");
    assert!(matches!(error, AppError::Document(_)), "{error}");
    assert_eq!(error.code(), "documentError");
    assert!(error.to_string().contains(".xyz"), "{error}");
}

#[tokio::test]
async fn empty_unsupported_extension_error_contains_extension() {
    let dir = TempDir::new().expect("创建临时目录失败");
    let path = dir.path().join("empty.bin");
    std::fs::write(&path, b"").expect("写入空文件失败");

    let error = extract_document(&path)
        .await
        .expect_err("空的不支持格式应当失败");
    assert_eq!(error.code(), "documentError");
    assert!(error.to_string().contains(".bin"), "{error}");
    assert!(!error.to_string().contains("文件为空"), "{error}");
}

#[tokio::test]
async fn plain_text_extensions_are_extracted() {
    let dir = TempDir::new().expect("创建临时目录失败");
    // 用户点名的五种格式，逐个确认走通全链路而不只是分派到解析器。
    let cases = [
        ("notes.txt", "纯文本正文"),
        ("README.md", "# 标题\n\n正文"),
        ("config.json", "{\"key\":\"value\"}"),
        ("script.py", "print('hi')"),
        ("app.log", "2026-12-12 INFO started"),
    ];
    for (name, body) in cases {
        let path = dir.path().join(name);
        std::fs::write(&path, body.as_bytes()).expect("写入临时文件失败");

        let material = extract_document(&path)
            .await
            .unwrap_or_else(|err| panic!("{name} 应解析成功: {err}"));
        assert_eq!(material.format, DocumentFormat::Text, "{name} 未进入文本分支");
        assert_eq!(material.texts.len(), 1, "{name} 应有单节文本");
        assert_eq!(material.texts[0].text, body.trim(), "{name} 正文不一致");
        assert!(material.images.is_empty(), "{name} 不应产出图片");
    }
}

#[tokio::test]
async fn gbk_text_file_does_not_produce_mojibake() {
    let dir = TempDir::new().expect("创建临时目录失败");
    let path = dir.path().join("gbk.txt");
    // 「中文日志」的 GBK 编码；UTF-8 解码必然失败，必须回落到 GB18030。
    std::fs::write(&path, [0xD6, 0xD0, 0xCE, 0xC4, 0xC8, 0xD5, 0xD6, 0xBE])
        .expect("写入临时文件失败");

    let material = extract_document(&path).await.expect("GBK 文本应能读取");
    assert_eq!(material.texts[0].text, "中文日志");
}

#[tokio::test]
async fn binary_renamed_as_text_is_rejected() {
    let dir = TempDir::new().expect("创建临时目录失败");
    let path = dir.path().join("fake.txt");
    std::fs::write(&path, b"MZ\x90\x00\x03\x00\x00\x00binary").expect("写入临时文件失败");

    let error = extract_document(&path)
        .await
        .expect_err("二进制内容不应被当作文本");
    assert!(error.to_string().contains("疑似二进制文件"), "{error}");
}

#[tokio::test]
async fn missing_file_returns_document_error() {
    let error = extract_document(Path::new("no-such-fixture.docx"))
        .await
        .expect_err("不存在的文件应当失败");
    assert!(matches!(error, AppError::Document(_)), "{error}");
    assert_eq!(error.code(), "documentError");
    assert!(error.to_string().contains("文件不存在"), "{error}");
}

#[tokio::test]
async fn extraction_keeps_fixtures_read_only() {
    let before_files = list_fixture_names();
    let before_snapshot = snapshot_fixture_files();

    for name in FIXTURE_NAMES {
        extract_document(&fixture_path(name))
            .await
            .unwrap_or_else(|err| panic!("提取 {name} 失败: {err}"));
    }

    assert_eq!(
        before_files,
        list_fixture_names(),
        "提取过程在夹具目录产生了新文件"
    );
    assert_eq!(
        before_snapshot,
        snapshot_fixture_files(),
        "提取过程修改了原夹具的长度或修改时间"
    );
}

#[tokio::test]
async fn legacy_doc_without_libreoffice_returns_readable_error() {
    let dir = TempDir::new().expect("创建临时目录失败");
    let path = dir.path().join("legacy.doc");
    // 非空但不合法的 OLE 字节：没有 LibreOffice 时报缺依赖，有 LibreOffice 时转换失败，
    // 两种情况错误信息都应指向 LibreOffice。
    std::fs::write(&path, b"\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1garbage").expect("写入临时文件失败");

    let error = extract_document(&path)
        .await
        .expect_err(".doc 应当返回错误");
    assert!(matches!(&error, AppError::Document(_)), "{error}");
    assert_eq!(error.code(), "documentError");
    assert!(error.to_string().contains("LibreOffice"), "{error}");
}

/// 坏文件只影响自身：同一入口随后解析合法文件仍成功。
/// 对应拖拽/选择文件失败后提示错误、但用户仍可继续添加与发送的链路。
#[tokio::test]
async fn corrupt_file_error_does_not_block_later_extraction() {
    let dir = TempDir::new().expect("创建临时目录失败");
    let broken = dir.path().join("broken.docx");
    std::fs::write(&broken, b"not a valid zip package").expect("写入坏文件失败");

    let error = extract_document(&broken)
        .await
        .expect_err("损坏的 docx 应当失败");
    assert!(matches!(&error, AppError::Document(_)), "{error}");
    assert_eq!(error.code(), "documentError");

    let material = extract_document(&fixture_path("sample.docx"))
        .await
        .expect("坏文件之后仍应能解析合法文档");
    assert!(
        material.texts.iter().any(|section| !section.text.trim().is_empty()),
        "合法文档应当提取到非空文本"
    );
}
