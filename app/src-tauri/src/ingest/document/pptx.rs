//! pptx 按页文本与图片提取：按幻灯片编号排序解析 `ppt/slides/slideN.xml`，
//! 并通过 slide rels 把 `ppt/media/*` 关联到所属幻灯片。

use std::collections::HashMap;
use std::path::Path;

use quick_xml::events::Event;

use super::ooxml::{self, ZipReader, attr_value, collect_images, normalize_part_path, parse_rels};
use super::{DocumentFormat, DocumentMaterial, DocumentTextSection};
use crate::error::{AppError, AppResult};

/// slide XML 条目的固定前缀，用于从条目名中取出幻灯片编号。
const SLIDE_PREFIX: &str = "ppt/slides/slide";
/// slide XML 条目的固定后缀。
const SLIDE_SUFFIX: &str = ".xml";
/// 幻灯片 rels 所在目录，也是 rels 中相对 Target 的基准目录。
const SLIDE_BASE_DIR: &str = "ppt/slides";
/// 全部媒体条目的前缀。
const MEDIA_PREFIX: &str = "ppt/media/";

pub(crate) fn extract(path: &Path, format: DocumentFormat) -> AppResult<DocumentMaterial> {
    let mut reader = ZipReader::open(path)?;

    // 按幻灯片编号的数值排序，避免 slide10 排在 slide2 之前。
    let mut slides: Vec<(u32, String)> = reader
        .entry_names()?
        .into_iter()
        .filter_map(|name| parse_slide_number(&name).map(|number| (number, name)))
        .collect();
    if slides.is_empty() {
        return Err(AppError::Document("文档未包含幻灯片".into()));
    }
    slides.sort_by_key(|(number, _)| *number);

    // 先收集全部媒体，再按页建立关联；未被任何页引用的图片保持 section_index = None。
    let mut images = collect_images(&mut reader, MEDIA_PREFIX, None)?;
    let image_index_by_name: HashMap<String, usize> = images
        .iter()
        .enumerate()
        .map(|(index, image)| (image.file_name.clone(), index))
        .collect();

    let mut texts = Vec::with_capacity(slides.len());
    let mut rel_warnings = Vec::new();
    for (section_index, (slide_number, entry_name)) in slides.iter().enumerate() {
        let (raw_text, embed_ids) = match reader.read_entry(entry_name)? {
            Some(bytes) => parse_slide_xml(&bytes, entry_name)?,
            None => (String::new(), Vec::new()),
        };

        let rels_name = format!("{SLIDE_BASE_DIR}/_rels/slide{slide_number}.xml.rels");
        match reader.read_entry(&rels_name)? {
            Some(rels_bytes) => {
                let relationships = parse_rels(&rels_bytes, &rels_name)?;
                for embed_id in &embed_ids {
                    let Some(target) = relationships.get(embed_id) else {
                        continue;
                    };
                    let part_path = normalize_part_path(SLIDE_BASE_DIR, target);
                    if let Some(image_index) = image_index_by_name.get(&part_path) {
                        images[*image_index].section_index = Some(section_index);
                    }
                }
            }
            None => rel_warnings.push(format!("第 {slide_number} 页缺少图片关系文件")),
        }

        texts.push(DocumentTextSection {
            index: section_index,
            label: Some(format!("幻灯片 {}", section_index + 1)),
            text: clean_section_text(&raw_text),
        });
    }

    let mut warnings = reader.warnings().to_vec();
    warnings.extend(rel_warnings);

    Ok(DocumentMaterial {
        source_path: path.to_string_lossy().into_owned(),
        format,
        texts,
        images,
        warnings,
    })
}

/// 从条目名 `ppt/slides/slide<N>.xml` 中取出 N；不匹配时返回 `None`。
fn parse_slide_number(entry_name: &str) -> Option<u32> {
    let digits = entry_name
        .strip_prefix(SLIDE_PREFIX)?
        .strip_suffix(SLIDE_SUFFIX)?;
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

/// 解析一页幻灯片：按 `t` 收集文本，`br` 与段落结束换行，同时收集 `blip` 的 `embed`。
fn parse_slide_xml(xml: &[u8], part_name: &str) -> AppResult<(String, Vec<String>)> {
    let mut reader = quick_xml::Reader::from_reader(xml);
    let mut raw_text = String::new();
    let mut embed_ids = Vec::new();
    let mut in_text_run = false;
    let mut started_element_count = 0usize;
    let mut open_element_count = 0usize;

    loop {
        match reader.read_event() {
            Ok(Event::Start(start)) => {
                started_element_count += 1;
                open_element_count += 1;
                match start.local_name().as_ref() {
                    "t" => in_text_run = true,
                    "br" => raw_text.push('\n'),
                    "blip" => {
                        if let Some(embed_id) = attr_value(&start, "embed") {
                            embed_ids.push(embed_id);
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(empty)) => {
                started_element_count += 1;
                match empty.local_name().as_ref() {
                    "br" => raw_text.push('\n'),
                    "blip" => {
                        if let Some(embed_id) = attr_value(&empty, "embed") {
                            embed_ids.push(embed_id);
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::End(end)) => {
                open_element_count = open_element_count.saturating_sub(1);
                match end.local_name().as_ref() {
                    "t" => in_text_run = false,
                    "p" => raw_text.push('\n'),
                    _ => {}
                }
            }
            Ok(Event::Text(text)) => {
                if in_text_run {
                    let content = text.xml10_content();
                    let unescaped = quick_xml::escape::unescape(content.as_ref())
                        .map(|value| value.into_owned())
                        .unwrap_or_else(|_| content.into_owned());
                    raw_text.push_str(&unescaped);
                }
            }
            Ok(Event::CData(cdata)) => {
                if in_text_run {
                    raw_text.push_str(cdata.as_ref());
                }
            }
            // quick-xml 0.42 把 `&amp;` 等实体作为独立事件发出，必须还原后并入文本。
            Ok(Event::GeneralRef(reference)) => {
                if in_text_run {
                    ooxml::push_reference(&mut raw_text, &reference);
                }
            }
            Ok(Event::Eof) => {
                ooxml::ensure_xml_complete(started_element_count, open_element_count, part_name)?;
                break;
            }
            Ok(_) => {}
            Err(err) => {
                return Err(ooxml::xml_parse_error(part_name, err));
            }
        }
    }

    Ok((raw_text, embed_ids))
}

/// 页末清理：去掉每行行尾空白、折叠连续空行并删除末尾空行。
fn clean_section_text(raw_text: &str) -> String {
    let mut lines: Vec<&str> = Vec::new();
    for line in raw_text.lines() {
        let trimmed = line.trim_end();
        if trimmed.is_empty() && lines.last().is_some_and(|last| last.is_empty()) {
            continue;
        }
        lines.push(trimmed);
    }
    while lines.last().is_some_and(|last| last.is_empty()) {
        lines.pop();
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use std::fs::File;
    use std::io::Write;
    use std::path::{Path, PathBuf};

    use tempfile::TempDir;

    use super::*;

    fn create_zip(dir: &TempDir, name: &str, entries: &[(&str, &[u8])]) -> PathBuf {
        let path = dir.path().join(name);
        let file = File::create(&path).expect("创建 zip 文件失败");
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

    fn slide_xml_with_text(text: &str) -> String {
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:txBody>
          <a:p><a:r><a:t>{text}</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>"#
        )
    }

    fn slide_xml_with_blip(text: &str, embed_id: &str) -> String {
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:txBody>
          <a:p><a:r><a:t>{text}</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
      <p:pic>
        <p:blipFill>
          <a:blip r:embed="{embed_id}"/>
        </p:blipFill>
      </p:pic>
    </p:spTree>
  </p:cSld>
</p:sld>"#
        )
    }

    fn extract_material(path: &Path) -> DocumentMaterial {
        extract(path, DocumentFormat::Pptx).expect("pptx 提取失败")
    }

    #[test]
    fn slides_are_sorted_by_numeric_number() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let slide10 = slide_xml_with_text("第十页文本");
        let slide2 = slide_xml_with_text("第二页文本");
        let path = create_zip(
            &dir,
            "order.pptx",
            &[
                ("ppt/slides/slide10.xml", slide10.as_bytes()),
                ("ppt/slides/slide2.xml", slide2.as_bytes()),
            ],
        );

        let material = extract_material(&path);
        assert_eq!(material.format, DocumentFormat::Pptx);
        assert_eq!(material.texts.len(), 2);

        assert_eq!(material.texts[0].index, 0);
        assert_eq!(material.texts[0].label.as_deref(), Some("幻灯片 1"));
        assert!(
            material.texts[0].text.contains("第二页文本"),
            "{}",
            material.texts[0].text
        );
        assert!(!material.texts[0].text.contains("第十页文本"));

        assert_eq!(material.texts[1].index, 1);
        assert_eq!(material.texts[1].label.as_deref(), Some("幻灯片 2"));
        assert!(
            material.texts[1].text.contains("第十页文本"),
            "{}",
            material.texts[1].text
        );
    }

    #[test]
    fn slide_rels_assigns_image_to_its_section() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let slide = slide_xml_with_blip("含图文本", "rId1");
        let relationships: &[u8] = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>
</Relationships>"#;
        let path = create_zip(
            &dir,
            "image.pptx",
            &[
                ("ppt/slides/slide2.xml", slide.as_bytes()),
                ("ppt/slides/_rels/slide2.xml.rels", relationships),
                ("ppt/media/image1.png", b"\x89PNG\r\n\x1a\n"),
            ],
        );

        let material = extract_material(&path);
        assert_eq!(material.images.len(), 1);
        assert_eq!(material.images[0].file_name, "ppt/media/image1.png");
        assert_eq!(material.images[0].mime_type, "image/png");
        assert_eq!(material.images[0].section_index, Some(0));
        assert!(material.warnings.is_empty(), "{:?}", material.warnings);
    }

    #[test]
    fn missing_rels_keeps_image_without_section() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let slide = slide_xml_with_blip("含图文本", "rId1");
        let path = create_zip(
            &dir,
            "no-rels.pptx",
            &[
                ("ppt/slides/slide3.xml", slide.as_bytes()),
                ("ppt/media/image1.png", b"\x89PNG"),
            ],
        );

        let material = extract_material(&path);
        assert_eq!(material.images.len(), 1);
        assert_eq!(material.images[0].section_index, None);
        assert!(
            material
                .warnings
                .iter()
                .any(|warning| warning.contains("缺少图片关系文件")),
            "{:?}",
            material.warnings
        );
    }

    #[test]
    fn truncated_slide_xml_returns_document_error() {
        let dir = TempDir::new().expect("创建临时目录失败");
        // 模拟幻灯片 XML 在 `<a:t>abc` 处被截断，应识别为内容不完整而不是成功返回部分文本。
        let truncated = r#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:txBody>
          <a:p><a:r><a:t>abc"#;
        let path = create_zip(
            &dir,
            "truncated.pptx",
            &[("ppt/slides/slide1.xml", truncated.as_bytes())],
        );

        let error = extract(&path, DocumentFormat::Pptx).expect_err("截断的幻灯片不应被当成成功");
        assert!(matches!(&error, AppError::Document(_)), "{error}");
        assert!(error.to_string().contains("不完整"), "{error}");
    }

    #[test]
    fn xml_declaration_only_returns_document_error() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let truncated = br#"<?xml version="1.0" encoding="UTF-8"?>"#;
        let path = create_zip(
            &dir,
            "declaration-only.pptx",
            &[("ppt/slides/slide1.xml", truncated)],
        );

        let error = extract(&path, DocumentFormat::Pptx).expect_err("缺少根元素应报错");
        assert!(matches!(&error, AppError::Document(_)), "{error}");
        assert!(error.to_string().contains("缺少根元素"), "{error}");
    }

    #[test]
    fn cdata_text_is_extracted() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let slide = slide_xml_with_text("<![CDATA[CDATA 正文]]>");
        let path = create_zip(
            &dir,
            "cdata.pptx",
            &[("ppt/slides/slide1.xml", slide.as_bytes())],
        );

        let material = extract_material(&path);
        assert!(
            material.texts[0].text.contains("CDATA 正文"),
            "CDATA 文本丢失: {}",
            material.texts[0].text
        );
    }

    #[test]
    fn entity_references_are_restored() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let slide = slide_xml_with_text("A&amp;B &lt;标签&gt; &#x4E2D;");
        let path = create_zip(
            &dir,
            "entities.pptx",
            &[("ppt/slides/slide1.xml", slide.as_bytes())],
        );

        let material = extract_material(&path);
        assert!(
            material.texts[0].text.contains("A&B <标签> 中"),
            "实体引用丢失: {}",
            material.texts[0].text
        );
    }

    #[test]
    fn package_without_slides_returns_document_error() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = create_zip(
            &dir,
            "empty.pptx",
            &[("[Content_Types].xml", b"<Types/>")],
        );

        let error = extract(&path, DocumentFormat::Pptx).expect_err("无幻灯片应报错");
        assert!(matches!(&error, AppError::Document(_)), "{error}");
        assert!(error.to_string().contains("文档未包含幻灯片"), "{error}");
    }

    #[test]
    fn corrupted_zip_returns_document_error() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = dir.path().join("broken.pptx");
        std::fs::write(&path, b"not a zip").expect("写入损坏文件失败");

        let error = extract(&path, DocumentFormat::Pptx).expect_err("损坏 zip 应报错");
        assert!(matches!(&error, AppError::Document(_)), "{error}");
    }
}
