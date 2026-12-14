//! 纯文本文件读取：把源码、日志、Markdown、配置等文本类文件统一提取成文本 section。
//!
//! 两个判定必须都在这里完成，且顺序固定：
//! 1. 先做二进制嗅探——扩展名可以随便改，内容不能；
//! 2. 再按编码解码——UTF-8 优先，GB18030 兜底，最后才 lossy。

use std::path::Path;

use super::{DocumentFormat, DocumentMaterial, DocumentTextSection};
use crate::error::{AppError, AppResult};

/// 二进制嗅探的取样长度：只看文件头部，避免为判定读入整个大文件。
const BINARY_SNIFF_BYTES: usize = 8 * 1024;
/// UTF-8 BOM。带 BOM 的文本必须剥掉，否则正文首字符永远是 U+FEFF。
const UTF8_BOM: &[u8] = b"\xEF\xBB\xBF";
/// 未提取到文本时的提示。
const EMPTY_TEXT_WARNING: &str = "文件未提取到文本";
/// 命中二进制特征时的提示。
const BINARY_FILE_MESSAGE: &str = "疑似二进制文件，不能作为纯文本读取";

/// 提取纯文本：整份文件作为一个 section（`index = 0`、无 label），不产生图片。
pub(crate) fn extract(path: &Path, format: DocumentFormat) -> AppResult<DocumentMaterial> {
    let bytes = std::fs::read(path)
        .map_err(|err| AppError::Document(format!("读取文件失败（{}）: {err}", path.display())))?;

    if has_binary_marker(&bytes) {
        return Err(AppError::Document(format!(
            "{BINARY_FILE_MESSAGE}: {}",
            path.display()
        )));
    }

    let (text, decode_warning) = decode_text(&bytes);
    let text = normalize_text(&text);

    let mut warnings = Vec::new();
    if let Some(warning) = decode_warning {
        warnings.push(warning.to_string());
    }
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
        images: Vec::new(),
        warnings,
    })
}

/// 判断是否为二进制内容。
///
/// 只看头部 [`BINARY_SNIFF_BYTES`]，命中任一特征即视为二进制：
/// - 出现 NUL 字节（UTF-16 文本在别的分支处理，这里一律拒绝）；
/// - 控制字符（除 `\t` `\n` `\r` `\x0C`）占比超过 30%。
///
/// 前一条是最主要的判据：改名成 .txt 的可执行文件、压缩包几乎必然含 NUL。
fn has_binary_marker(bytes: &[u8]) -> bool {
    let sample = &bytes[..bytes.len().min(BINARY_SNIFF_BYTES)];
    if sample.is_empty() {
        return false;
    }
    if sample.contains(&0) {
        return true;
    }
    let control_count = sample
        .iter()
        .filter(|byte| {
            let value = **byte;
            value < 0x20 && !matches!(value, b'\t' | b'\n' | b'\r' | 0x0C)
        })
        .count();
    // 用整数比较避免浮点：控制字符 > 30% 等价于 count * 10 > len * 3。
    control_count * 10 > sample.len() * 3
}

/// 解码文本：UTF-8 → GB18030 → UTF-8 lossy。
///
/// 返回解码后的文本与可选提示。GB18030 命中时给出提示，让用户知道
/// 「这份文件不是 UTF-8」，而不是静默接受。
fn decode_text(bytes: &[u8]) -> (String, Option<&'static str>) {
    let payload = bytes.strip_prefix(UTF8_BOM).unwrap_or(bytes);
    if let Ok(text) = std::str::from_utf8(payload) {
        return (text.to_string(), None);
    }
    // GB18030 是 GBK 的超集，能读 GB2312/GBK；中文 .txt/.log/.csv 多用这一族。
    let (decoded, had_errors) = encoding_rs::GB18030.decode_without_bom_handling(payload);
    if !had_errors {
        return (
            decoded.into_owned(),
            Some("文件不是 UTF-8 编码，已按 GB18030 读取"),
        );
    }
    (String::from_utf8_lossy(payload).into_owned(), Some("文件编码无法识别，已按 UTF-8 尽力读取，可能出现乱码"))
}

/// 清理文本：统一换行为 `\n`，逐行去尾部空白，整体 trim。
///
/// 与 docx 不同，纯文本不做「压缩连续空行」：代码和日志的空行有语义，
/// 压缩会破坏缩进结构。这里只统一换行符并去掉行尾空白。
fn normalize_text(raw: &str) -> String {
    let unified = raw.replace("\r\n", "\n").replace('\r', "\n");
    unified
        .split('\n')
        .map(str::trim_end)
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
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

    fn extract_ok(path: &Path) -> DocumentMaterial {
        extract(path, DocumentFormat::Text).expect("纯文本应当提取成功")
    }

    #[test]
    fn extracts_plain_text_as_single_section() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = write_file(&dir, "a.txt", "第一行\n第二行".as_bytes());

        let material = extract_ok(&path);
        assert_eq!(material.format, DocumentFormat::Text);
        assert_eq!(material.texts.len(), 1);
        assert_eq!(material.texts[0].index, 0);
        assert_eq!(material.texts[0].label, None);
        assert_eq!(material.texts[0].text, "第一行\n第二行");
        assert!(material.images.is_empty());
        assert!(material.warnings.is_empty());
    }

    #[test]
    fn crlf_and_cr_are_unified_to_lf() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = write_file(&dir, "a.txt", b"a\r\nb\rc\nd");
        assert_eq!(extract_ok(&path).texts[0].text, "a\nb\nc\nd");
    }

    #[test]
    fn utf8_bom_is_stripped() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let mut bytes = Vec::from(UTF8_BOM);
        bytes.extend_from_slice("带BOM的正文".as_bytes());
        let path = write_file(&dir, "a.md", &bytes);

        let text = &extract_ok(&path).texts[0].text;
        assert_eq!(text, "带BOM的正文");
        assert!(!text.starts_with('\u{FEFF}'), "BOM 必须剥离");
    }

    #[test]
    fn gbk_text_is_decoded_without_mojibake() {
        let dir = TempDir::new().expect("创建临时目录失败");
        // 「中文日志」的 GBK 编码。
        let path = write_file(&dir, "gbk.log", &[0xD6, 0xD0, 0xCE, 0xC4, 0xC8, 0xD5, 0xD6, 0xBE]);

        let material = extract_ok(&path);
        assert_eq!(material.texts[0].text, "中文日志");
        assert!(
            material
                .warnings
                .iter()
                .any(|warning| warning.contains("GB18030")),
            "{:?}",
            material.warnings
        );
    }

    #[test]
    fn binary_content_is_rejected_even_with_text_extension() {
        let dir = TempDir::new().expect("创建临时目录失败");
        // 改名成 .txt 的可执行文件：MZ 头 + NUL。
        let path = write_file(&dir, "fake.txt", b"MZ\x90\x00\x03\x00\x00\x00payload");

        let error = extract(&path, DocumentFormat::Text).expect_err("二进制内容必须被拒绝");
        assert!(matches!(error, AppError::Document(_)), "{error}");
        assert!(error.to_string().contains(BINARY_FILE_MESSAGE), "{error}");
    }

    #[test]
    fn high_control_character_ratio_is_treated_as_binary() {
        let dir = TempDir::new().expect("创建临时目录失败");
        // 无 NUL 但满是控制字符：仍应判为二进制。
        let mut bytes = Vec::new();
        for _ in 0..64 {
            bytes.push(0x01);
        }
        bytes.extend_from_slice(b"text");
        let path = write_file(&dir, "control.txt", &bytes);

        let error = extract(&path, DocumentFormat::Text).expect_err("控制字符占多数应判为二进制");
        assert!(error.to_string().contains(BINARY_FILE_MESSAGE), "{error}");
    }

    #[test]
    fn empty_file_warns_but_succeeds() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = write_file(&dir, "empty.md", b"");

        // 空文件的「文件为空」判定在分派层，这里只验证本模块自身不报错。
        let material = extract_ok(&path);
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
    fn whitespace_only_file_normalizes_to_empty() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = write_file(&dir, "blank.txt", b"  \n\t\n   ");

        let material = extract_ok(&path);
        assert!(material.texts[0].text.is_empty());
    }

    #[test]
    fn code_indentation_and_blank_lines_are_preserved() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let source = "def run():\n    x = 1\n\n\n    return x";
        let path = write_file(&dir, "a.py", source.as_bytes());

        // 纯文本不压缩连续空行：代码里的空行有语义。
        assert_eq!(extract_ok(&path).texts[0].text, source);
    }

    #[test]
    fn trailing_whitespace_per_line_is_trimmed() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = write_file(&dir, "a.txt", b"line1   \nline2\t\t\n");

        assert_eq!(extract_ok(&path).texts[0].text, "line1\nline2");
    }

    #[test]
    fn missing_file_reports_readable_error() {
        let error = extract(Path::new("no-such-file.txt"), DocumentFormat::Text)
            .expect_err("不存在的文件应报错");
        assert!(error.to_string().contains("读取文件失败"), "{error}");
    }
}
