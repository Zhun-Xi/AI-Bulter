//! OOXML 公共工具：zip 条目读取、XML 事件辅助、rels 解析、MIME 推断与图片收集。
//!
//! docx / pptx / xlsx / ods 解析器共用这里的实现，避免各自重复处理命名空间、
//! 路径规范化与解压上限。
//
// 本模块的辅助函数由后续任务实现的格式解析器调用，当前阶段暂无调用方。
#![allow(dead_code)]

use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;

use quick_xml::XmlVersion;
use quick_xml::escape::resolve_predefined_entity;
use quick_xml::events::{BytesRef, BytesStart, Event};

use super::{DocumentImage, MAX_IMAGE_BYTES, MAX_IMAGES, MAX_ZIP_ENTRY_BYTES, MAX_ZIP_TOTAL_BYTES};
use crate::error::{AppError, AppResult};

/// 受解压上限保护的 zip 读取器。
pub(crate) struct ZipReader {
    archive: zip::ZipArchive<File>,
    warnings: Vec<String>,
    max_entry_bytes: u64,
    max_total_bytes: u64,
    decompressed_bytes: u64,
}

impl ZipReader {
    pub(crate) fn open(path: &Path) -> AppResult<Self> {
        Self::open_with_limits(path, MAX_ZIP_ENTRY_BYTES, MAX_ZIP_TOTAL_BYTES)
    }

    fn open_with_limits(
        path: &Path,
        max_entry_bytes: u64,
        max_total_bytes: u64,
    ) -> AppResult<Self> {
        let file = File::open(path).map_err(|err| {
            AppError::Document(format!("无法打开压缩包（{}）: {err}", path.display()))
        })?;
        let archive = zip::ZipArchive::new(file).map_err(|err| {
            AppError::Document(format!("压缩包结构损坏（{}）: {err}", path.display()))
        })?;
        Ok(Self {
            archive,
            warnings: Vec::new(),
            max_entry_bytes,
            max_total_bytes,
            decompressed_bytes: 0,
        })
    }

    /// 按名称读取条目；不存在返回 `None`，单条超限跳过并记录 warning。
    pub(crate) fn read_entry(&mut self, name: &str) -> AppResult<Option<Vec<u8>>> {
        let declared_size = match self.archive.by_name(name) {
            Ok(entry) => entry.size(),
            Err(zip::result::ZipError::FileNotFound) => return Ok(None),
            Err(err) => {
                return Err(AppError::Document(format!(
                    "读取压缩包条目失败（{name}）: {err}"
                )));
            }
        };

        if declared_size > self.max_entry_bytes {
            self.push_warning(format!(
                "压缩包条目 {name} 声明大小约 {} MB，超过单条 {} MB 上限，已跳过",
                declared_size / 1024 / 1024,
                self.max_entry_bytes / 1024 / 1024
            ));
            return Ok(None);
        }
        if self.decompressed_bytes.saturating_add(declared_size) > self.max_total_bytes {
            return Err(self.total_limit_error());
        }

        let entry = self
            .archive
            .by_name(name)
            .map_err(|err| AppError::Document(format!("读取压缩包条目失败（{name}）: {err}")))?;
        let mut bytes = Vec::new();
        entry
            .take(self.max_entry_bytes + 1)
            .read_to_end(&mut bytes)
            .map_err(|err| AppError::Document(format!("解压压缩包条目失败（{name}）: {err}")))?;

        if bytes.len() as u64 > self.max_entry_bytes {
            self.push_warning(format!(
                "压缩包条目 {name} 实际解压后超过单条 {} MB 上限，已跳过",
                self.max_entry_bytes / 1024 / 1024
            ));
            return Ok(None);
        }

        self.decompressed_bytes = self.decompressed_bytes.saturating_add(bytes.len() as u64);
        if self.decompressed_bytes > self.max_total_bytes {
            return Err(self.total_limit_error());
        }
        Ok(Some(bytes))
    }

    /// 列出压缩包内全部条目名（含目录条目）。
    pub(crate) fn entry_names(&mut self) -> AppResult<Vec<String>> {
        self.archive
            .file_names()
            .map(|name| {
                name.map(|name| name.into_owned())
                    .map_err(|err| AppError::Document(format!("读取压缩包条目名失败: {err}")))
            })
            .collect()
    }

    pub(crate) fn warnings(&self) -> &[String] {
        &self.warnings
    }

    fn push_warning(&mut self, warning: String) {
        self.warnings.push(warning);
    }

    fn total_limit_error(&self) -> AppError {
        AppError::Document(format!(
            "压缩包累计解压量超过 {} MB 上限，疑似压缩炸弹",
            self.max_total_bytes / 1024 / 1024
        ))
    }
}

/// 取事件对应标签的本地名（去掉命名空间前缀）；非标签事件返回 `None`。
pub(crate) fn local_name(event: &Event<'_>) -> Option<String> {
    let name = match event {
        Event::Start(start) => start.local_name(),
        Event::Empty(empty) => empty.local_name(),
        Event::End(end) => end.local_name(),
        _ => return None,
    };
    Some(name.into_inner().to_string())
}

/// 校验 XML 事件流读到 EOF 时的完整性。
///
/// quick-xml 在输入被截断时只返回 `Eof`，不会主动报错。这里要求：
/// 1. 至少出现过根元素，避免「只剩 XML 声明」的空前缀被当成合法空文档；
/// 2. EOF 时所有元素都已闭合。
///
/// 合法的空正文（根元素存在但没有任何文本节点）仍视为完整。
///
/// 有意取舍：这里只校验结构闭合，不校验标签名与命名空间前缀是否合法。
/// quick-xml 本身不做命名空间校验，自研 Name 校验成本高、收益低。
pub(crate) fn ensure_xml_complete(
    started_element_count: usize,
    open_element_count: usize,
    part_name: &str,
) -> AppResult<()> {
    if started_element_count == 0 {
        return Err(AppError::Document(format!(
            "{part_name} 内容不完整（缺少根元素），文件可能已被截断或损坏"
        )));
    }
    if open_element_count > 0 {
        return Err(AppError::Document(format!(
            "{part_name} 内容不完整（仍有 {open_element_count} 个元素未闭合），文件可能已被截断或损坏"
        )));
    }
    Ok(())
}

/// 把 quick-xml 的解析错误包装成统一文案，避免截断位置不同导致提示口径不一致。
pub(crate) fn xml_parse_error(part_name: &str, error: impl std::fmt::Display) -> AppError {
    AppError::Document(format!(
        "解析 {part_name} 失败（内容可能不完整或已损坏）: {error}"
    ))
}

/// 按本地名读取属性值，自动忽略命名空间前缀（如 `r:embed` 对 `embed`）。
pub(crate) fn attr_value(start: &BytesStart<'_>, local_attr_name: &str) -> Option<String> {
    start.attributes().flatten().find_map(|attribute| {
        if attribute.key.local_name().as_ref() != local_attr_name {
            return None;
        }
        attribute
            .normalized_value(XmlVersion::Implicit1_0)
            .ok()
            .map(|value| value.into_owned())
    })
}

/// 还原实体引用：先解析字符引用，再查预定义实体，未知实体原样保留。
///
/// quick-xml 0.42 把 `&amp;` 这类实体作为独立的 `Event::GeneralRef` 发出，
/// 所有收集文本的解析器都必须处理该事件，否则会出现「实体整体丢失」。
pub(crate) fn push_reference(text: &mut String, reference: &BytesRef<'_>) {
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

/// 解析 `.rels`：返回 `Id -> Target` 映射（Target 保持原始相对路径）。
pub(crate) fn parse_rels(xml: &[u8], part_name: &str) -> AppResult<HashMap<String, String>> {
    let mut reader = quick_xml::Reader::from_reader(xml);
    let mut relationships = HashMap::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(start)) | Ok(Event::Empty(start)) => {
                if start.local_name().as_ref() != "Relationship" {
                    continue;
                }
                let (Some(id), Some(target)) =
                    (attr_value(&start, "Id"), attr_value(&start, "Target"))
                else {
                    continue;
                };
                relationships.insert(id, target);
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(err) => {
                return Err(xml_parse_error(part_name, err));
            }
        }
    }
    Ok(relationships)
}

/// 把 rels 中的相对 Target 规范化为包内路径。
///
/// 例：base "ppt/slides" + "../media/a.png" → "ppt/media/a.png"；
/// base "word" + "media/a.png" → "word/media/a.png"；前导 `/` 视为包根。
pub(crate) fn normalize_part_path(base_dir: &str, target: &str) -> String {
    let target = target.replace('\\', "/");
    if target.starts_with('/') {
        return normalize_segments("", &target);
    }
    normalize_segments(base_dir, &target)
}

fn normalize_segments(base_dir: &str, target: &str) -> String {
    let mut segments: Vec<&str> = Vec::new();
    for segment in base_dir.split('/').chain(target.split('/')) {
        match segment {
            "" | "." => {}
            ".." => {
                segments.pop();
            }
            other => segments.push(other),
        }
    }
    segments.join("/")
}

/// 按扩展名推断图片 MIME，未知时返回 `application/octet-stream`。
pub(crate) fn mime_type_for(file_name: &str) -> &'static str {
    let Some((_, extension)) = file_name.rsplit_once('.') else {
        return "application/octet-stream";
    };
    match extension.to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "webp" => "image/webp",
        "tif" | "tiff" => "image/tiff",
        "svg" => "image/svg+xml",
        "emf" => "image/emf",
        "wmf" => "image/wmf",
        _ => "application/octet-stream",
    }
}

/// 收集指定前缀下的图片条目，id 按 `img-1` 稳定递增。
///
/// 单图超过 [`MAX_IMAGE_BYTES`]、总数超过 [`MAX_IMAGES`] 时跳过并写 warning。
pub(crate) fn collect_images(
    reader: &mut ZipReader,
    prefix: &str,
    section_index: Option<usize>,
) -> AppResult<Vec<DocumentImage>> {
    let entry_names = reader.entry_names()?;
    let mut images = Vec::new();
    for name in entry_names {
        if !name.starts_with(prefix) || name.ends_with('/') {
            continue;
        }
        if images.len() >= MAX_IMAGES {
            reader.push_warning(format!(
                "图片数量超过 {MAX_IMAGES} 张上限，仅保留前 {MAX_IMAGES} 张"
            ));
            break;
        }
        let Some(bytes) = reader.read_entry(&name)? else {
            continue;
        };
        if bytes.len() as u64 > MAX_IMAGE_BYTES {
            reader.push_warning(format!(
                "图片 {name} 超过 {} MB 上限，已跳过",
                MAX_IMAGE_BYTES / 1024 / 1024
            ));
            continue;
        }
        images.push(DocumentImage {
            id: format!("img-{}", images.len() + 1),
            section_index,
            file_name: name.clone(),
            mime_type: mime_type_for(&name).to_string(),
            bytes,
        });
    }
    Ok(images)
}

#[cfg(test)]
mod tests {
    use std::io::Write;
    use std::path::PathBuf;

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

    #[test]
    fn read_entry_returns_bytes_or_none() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = create_zip(&dir, "a.docx", &[("word/document.xml", b"<w:document/>")]);
        let mut reader = ZipReader::open(&path).expect("打开 zip 失败");

        let bytes = reader
            .read_entry("word/document.xml")
            .expect("读取条目失败");
        assert_eq!(bytes.as_deref(), Some(&b"<w:document/>"[..]));
        assert!(
            reader
                .read_entry("word/missing.xml")
                .expect("读取缺失条目失败")
                .is_none()
        );
        assert!(reader.warnings().is_empty());
    }

    #[test]
    fn oversized_entry_is_skipped_with_warning() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = create_zip(&dir, "a.docx", &[("word/document.xml", b"0123456789")]);
        let mut reader = ZipReader::open_with_limits(&path, 4, 1024).expect("打开 zip 失败");

        assert!(
            reader
                .read_entry("word/document.xml")
                .expect("读取条目失败")
                .is_none()
        );
        assert_eq!(reader.warnings().len(), 1);
        assert!(reader.warnings()[0].contains("word/document.xml"));
    }

    #[test]
    fn exceeding_total_limit_is_an_error() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = create_zip(&dir, "a.docx", &[("word/document.xml", b"0123456789")]);
        let mut reader = ZipReader::open_with_limits(&path, 64, 5).expect("打开 zip 失败");

        let error = reader
            .read_entry("word/document.xml")
            .expect_err("累计解压超限应报错");
        assert!(error.to_string().contains("压缩炸弹"), "{error}");
    }

    #[test]
    fn entry_names_lists_all_entries() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = create_zip(
            &dir,
            "a.docx",
            &[("word/document.xml", b"a"), ("word/media/image1.png", b"b")],
        );
        let mut reader = ZipReader::open(&path).expect("打开 zip 失败");

        let mut names = reader.entry_names().expect("读取条目名失败");
        names.sort();
        assert_eq!(names, vec!["word/document.xml", "word/media/image1.png"]);
    }

    #[test]
    fn parse_rels_maps_relationship_id_to_target() {
        let xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="image" Target="media/image1.png"/>
  <Relationship Id="rId2" Type="image" Target="../media/image2.jpeg"/>
</Relationships>"#;

        let relationships =
            parse_rels(xml, "ppt/slides/_rels/slide1.xml.rels").expect("解析 rels 失败");
        assert_eq!(relationships.len(), 2);
        assert_eq!(relationships["rId1"], "media/image1.png");
        assert_eq!(relationships["rId2"], "../media/image2.jpeg");
    }

    #[test]
    fn parse_rels_error_contains_part_path() {
        // 结束标签不匹配，quick-xml 会返回错误。
        let xml = b"<Relationships><Relationship></Relationships>";
        let error =
            parse_rels(xml, "ppt/slides/_rels/slide1.xml.rels").expect_err("非法 rels 应当报错");
        assert!(
            error
                .to_string()
                .contains("ppt/slides/_rels/slide1.xml.rels"),
            "{error}"
        );
    }

    #[test]
    fn normalize_part_path_handles_relative_and_absolute_targets() {
        assert_eq!(
            normalize_part_path("ppt/slides", "../media/a.png"),
            "ppt/media/a.png"
        );
        assert_eq!(
            normalize_part_path("word", "media/a.png"),
            "word/media/a.png"
        );
        assert_eq!(
            normalize_part_path("word", "./media/a.png"),
            "word/media/a.png"
        );
        assert_eq!(
            normalize_part_path("ppt/slides", "/ppt/media/a.png"),
            "ppt/media/a.png"
        );
        assert_eq!(
            normalize_part_path("ppt/slides", "../slides/slide1.xml"),
            "ppt/slides/slide1.xml"
        );
    }

    #[test]
    fn mime_type_is_inferred_from_extension() {
        assert_eq!(mime_type_for("word/media/image1.png"), "image/png");
        assert_eq!(mime_type_for("word/media/image1.JPG"), "image/jpeg");
        assert_eq!(mime_type_for("word/media/image1.jpeg"), "image/jpeg");
        assert_eq!(mime_type_for("word/media/image1.gif"), "image/gif");
        assert_eq!(mime_type_for("word/media/image1.bmp"), "image/bmp");
        assert_eq!(mime_type_for("word/media/image1.webp"), "image/webp");
        assert_eq!(mime_type_for("word/media/image1.tiff"), "image/tiff");
        assert_eq!(mime_type_for("word/media/image1.svg"), "image/svg+xml");
        assert_eq!(mime_type_for("word/media/image1.emf"), "image/emf");
        assert_eq!(mime_type_for("word/media/image1.wmf"), "image/wmf");
        assert_eq!(
            mime_type_for("word/media/unknown.bin"),
            "application/octet-stream"
        );
        assert_eq!(
            mime_type_for("word/media/noext"),
            "application/octet-stream"
        );
    }

    #[test]
    fn collect_images_filters_prefix_and_assigns_stable_ids() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = create_zip(
            &dir,
            "a.docx",
            &[
                ("word/media/image1.png", b"\x89PNG"),
                ("word/media/image2.jpg", b"\xFF\xD8\xFF"),
                ("word/other/image3.png", b"\x89PNG"),
                ("ppt/media/image4.gif", b"GIF89a"),
            ],
        );
        let mut reader = ZipReader::open(&path).expect("打开 zip 失败");

        let images = collect_images(&mut reader, "word/media/", Some(0)).expect("收集图片失败");
        assert_eq!(images.len(), 2);
        assert_eq!(images[0].id, "img-1");
        assert_eq!(images[0].file_name, "word/media/image1.png");
        assert_eq!(images[0].mime_type, "image/png");
        assert_eq!(images[0].bytes, b"\x89PNG");
        assert_eq!(images[0].section_index, Some(0));
        assert_eq!(images[1].id, "img-2");
        assert_eq!(images[1].mime_type, "image/jpeg");
        assert!(reader.warnings().is_empty());
    }
}
