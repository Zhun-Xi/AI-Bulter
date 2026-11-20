//! 老式 doc / xls / ppt 格式的提取入口：调用 LibreOffice headless 转成 ooxml 后，
//! 复用 docx / pptx / spreadsheet 解析器。
//!
//! 转换在 `tempfile::TempDir` 内完成，函数结束即随目录回收；原文件始终只读。

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

use tempfile::TempDir;

use super::{DocumentFormat, DocumentMaterial, docx, pptx, spreadsheet};
use crate::error::{AppError, AppResult};

/// LibreOffice 可执行文件路径的环境变量名。
const LIBREOFFICE_ENV: &str = "LIBREOFFICE_PATH";
/// 单次转换的最长等待时间。
const CONVERT_TIMEOUT: Duration = Duration::from_secs(120);
/// 轮询子进程退出的间隔。
const POLL_INTERVAL: Duration = Duration::from_millis(100);
/// 错误信息中保留的 stderr 字符上限。
const STDERR_SUMMARY_LIMIT: usize = 500;
/// 转换过程 stderr 的落盘文件名，避免管道无人读取导致子进程阻塞。
const STDERR_LOG_FILE_NAME: &str = "soffice-stderr.log";
/// 未检测到 LibreOffice 时的固定提示。
const MISSING_SOFFICE_MESSAGE: &str = "老式 .doc/.ppt 需要 LibreOffice 转换，但未检测到 soffice；请安装 LibreOffice 或另存为 .docx/.pptx 后重试";
/// 转换成功后追加的提示。
const CONVERTED_WARNING: &str = "已通过 LibreOffice 转换后提取";

/// Windows 下可执行文件在 PATH 中可能带扩展名，两种写法都尝试。
#[cfg(windows)]
const SOFFICE_EXECUTABLE_NAMES: &[&str] = &["soffice", "soffice.exe"];
#[cfg(not(windows))]
const SOFFICE_EXECUTABLE_NAMES: &[&str] = &["soffice"];

/// 提取老式格式：先转成 ooxml，再交给对应解析器，最后把格式与来源改回原值。
///
/// `.xls` 正常情况下由 `spreadsheet` 直接读取，这里保留分支仅为兼容显式传入
/// `DocumentFormat::Xls` 的调用方。
pub(crate) fn extract(path: &Path, format: DocumentFormat) -> AppResult<DocumentMaterial> {
    let target_ext = get_target_extension(format)?;
    let soffice =
        locate_soffice().ok_or_else(|| AppError::Document(MISSING_SOFFICE_MESSAGE.to_string()))?;

    let out_dir =
        TempDir::new().map_err(|err| AppError::Document(format!("创建转换临时目录失败: {err}")))?;
    let converted_path = run_conversion(&soffice, target_ext, out_dir.path(), path)?;

    let mut material = match format {
        DocumentFormat::Doc => docx::extract(&converted_path, DocumentFormat::Docx)?,
        DocumentFormat::Ppt => pptx::extract(&converted_path, DocumentFormat::Pptx)?,
        DocumentFormat::Xls => spreadsheet::extract(&converted_path, DocumentFormat::Xlsx)?,
        other => {
            return Err(AppError::Document(format!(
                "{other:?} 不需要 LibreOffice 转换"
            )));
        }
    };

    material.format = format;
    material.source_path = path.display().to_string();
    material.warnings.push(CONVERTED_WARNING.to_string());
    Ok(material)
}

/// 老式格式对应的 ooxml 扩展名。
fn get_target_extension(format: DocumentFormat) -> AppResult<&'static str> {
    match format {
        DocumentFormat::Doc => Ok("docx"),
        DocumentFormat::Ppt => Ok("pptx"),
        DocumentFormat::Xls => Ok("xlsx"),
        other => Err(AppError::Document(format!(
            "{other:?} 不需要 LibreOffice 转换"
        ))),
    }
}

/// 按「环境变量 → PATH → 常见安装路径」的顺序定位 soffice。
fn locate_soffice() -> Option<PathBuf> {
    let env_value = std::env::var_os(LIBREOFFICE_ENV);
    let path_value = std::env::var_os("PATH");
    locate_soffice_with(
        env_value.as_deref(),
        path_value.as_deref(),
        &get_soffice_candidate_paths(),
    )
}

/// 纯查找逻辑，便于在不依赖本机环境的情况下单测顺序与存在性判断。
fn locate_soffice_with(
    env_value: Option<&OsStr>,
    path_value: Option<&OsStr>,
    candidates: &[PathBuf],
) -> Option<PathBuf> {
    if let Some(value) = env_value {
        let path = PathBuf::from(value);
        if path.is_file() {
            return Some(path);
        }
    }
    if let Some(value) = path_value
        && let Some(path) = find_soffice_in_path(value)
    {
        return Some(path);
    }
    candidates
        .iter()
        .find(|candidate| candidate.is_file())
        .cloned()
}

/// 在 PATH 的每个目录下查找 soffice 可执行文件。
fn find_soffice_in_path(path_value: &OsStr) -> Option<PathBuf> {
    for dir in std::env::split_paths(path_value) {
        for name in SOFFICE_EXECUTABLE_NAMES {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// 各平台的常见安装位置。
fn get_soffice_candidate_paths() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if cfg!(windows) {
        candidates.push(PathBuf::from(
            r"C:\Program Files\LibreOffice\program\soffice.exe",
        ));
        candidates.push(PathBuf::from(
            r"C:\Program Files (x86)\LibreOffice\program\soffice.exe",
        ));
    } else if cfg!(target_os = "macos") {
        candidates.push(PathBuf::from(
            "/Applications/LibreOffice.app/Contents/MacOS/soffice",
        ));
    } else {
        candidates.push(PathBuf::from("/usr/bin/soffice"));
        candidates.push(PathBuf::from("/usr/lib/libreoffice/program/soffice"));
    }
    candidates
}

/// 构造 soffice 参数：`--headless --convert-to <ext> --outdir <dir> <input>`。
fn build_convert_args(target_ext: &str, out_dir: &Path, input: &Path) -> Vec<OsString> {
    vec![
        OsString::from("--headless"),
        OsString::from("--convert-to"),
        OsString::from(target_ext),
        OsString::from("--outdir"),
        out_dir.as_os_str().to_os_string(),
        input.as_os_str().to_os_string(),
    ]
}

/// 执行转换并返回输出文件路径；失败时返回带 stderr 摘要的可读错误。
fn run_conversion(
    soffice: &Path,
    target_ext: &str,
    out_dir: &Path,
    input: &Path,
) -> AppResult<PathBuf> {
    let stderr_path = out_dir.join(STDERR_LOG_FILE_NAME);
    let stderr_file = std::fs::File::create(&stderr_path)
        .map_err(|err| AppError::Document(format!("创建转换日志文件失败: {err}")))?;

    let mut child = Command::new(soffice)
        .args(build_convert_args(target_ext, out_dir, input))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(stderr_file))
        .spawn()
        .map_err(|err| {
            AppError::Document(format!(
                "启动 LibreOffice 失败（{}）: {err}",
                soffice.display()
            ))
        })?;

    let status = wait_child_with_timeout(&mut child)?;
    let stderr_text = std::fs::read(&stderr_path)
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
        .unwrap_or_default();
    let output_path = build_output_path(out_dir, input, target_ext);

    if !status.success() {
        return Err(AppError::Document(format!(
            "LibreOffice 转换失败（退出码 {}）: {}",
            format_exit_code(status),
            summarize_stderr(&stderr_text)
        )));
    }
    if !output_path.is_file() {
        return Err(AppError::Document(format!(
            "LibreOffice 转换未生成目标文件（{}）: {}",
            output_path.display(),
            summarize_stderr(&stderr_text)
        )));
    }
    Ok(output_path)
}

/// 轮询等待子进程退出，超时则 kill 并报错。
fn wait_child_with_timeout(child: &mut Child) -> AppResult<ExitStatus> {
    let started_at = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) => {}
            Err(err) => {
                return Err(AppError::Document(format!(
                    "等待 LibreOffice 转换进程失败: {err}"
                )));
            }
        }
        if started_at.elapsed() >= CONVERT_TIMEOUT {
            let _ = child.kill();
            let _ = child.wait();
            return Err(AppError::Document(format!(
                "LibreOffice 转换超时（超过 {} 秒），请检查文件是否损坏",
                CONVERT_TIMEOUT.as_secs()
            )));
        }
        std::thread::sleep(POLL_INTERVAL);
    }
}

/// LibreOffice 的输出文件名：`<输入 stem>.<目标扩展>`。
fn build_output_path(out_dir: &Path, input: &Path, target_ext: &str) -> PathBuf {
    out_dir
        .join(input.file_stem().unwrap_or_default())
        .with_extension(target_ext)
}

fn format_exit_code(status: ExitStatus) -> String {
    status
        .code()
        .map_or_else(|| "未知".to_string(), |code| code.to_string())
}

/// 取 stderr 的非空摘要，最多 `STDERR_SUMMARY_LIMIT` 个字符。
fn summarize_stderr(stderr_text: &str) -> String {
    let trimmed = stderr_text.trim();
    if trimmed.is_empty() {
        return "无错误输出".to_string();
    }
    let total_chars = trimmed.chars().count();
    let summary: String = trimmed.chars().take(STDERR_SUMMARY_LIMIT).collect();
    if total_chars > STDERR_SUMMARY_LIMIT {
        format!("{summary}…")
    } else {
        summary
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use super::*;

    fn write_placeholder(path: &Path) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("创建测试目录失败");
        }
        std::fs::write(path, b"").expect("写入占位文件失败");
    }

    #[test]
    fn build_convert_args_keeps_required_order() {
        let args = build_convert_args(
            "docx",
            Path::new("C:/temp/out"),
            Path::new("C:/docs/report.doc"),
        );
        let expected = vec![
            OsString::from("--headless"),
            OsString::from("--convert-to"),
            OsString::from("docx"),
            OsString::from("--outdir"),
            OsString::from("C:/temp/out"),
            OsString::from("C:/docs/report.doc"),
        ];
        assert_eq!(args, expected);
    }

    #[test]
    fn locate_soffice_ignores_missing_env_path() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let empty_path_dir = dir.path().join("empty-path");
        std::fs::create_dir_all(&empty_path_dir).expect("创建空 PATH 目录失败");
        let missing_env = dir.path().join("libreoffice").join("soffice.exe");
        let missing_candidate = dir.path().join("candidate").join("soffice.exe");

        let found = locate_soffice_with(
            Some(missing_env.as_os_str()),
            Some(empty_path_dir.as_os_str()),
            &[missing_candidate],
        );
        assert_eq!(found, None);
    }

    #[test]
    fn locate_soffice_prefers_env_then_path_then_candidates() {
        let dir = TempDir::new().expect("创建临时目录失败");

        let env_soffice = dir.path().join("env").join("soffice.exe");
        write_placeholder(&env_soffice);
        let path_dir = dir.path().join("path-dir");
        let path_soffice = path_dir.join("soffice");
        write_placeholder(&path_soffice);
        let candidate = dir.path().join("candidate").join("soffice.exe");
        write_placeholder(&candidate);

        assert_eq!(
            locate_soffice_with(
                Some(env_soffice.as_os_str()),
                Some(path_dir.as_os_str()),
                std::slice::from_ref(&candidate),
            ),
            Some(env_soffice)
        );
        assert_eq!(
            locate_soffice_with(
                None,
                Some(path_dir.as_os_str()),
                std::slice::from_ref(&candidate),
            ),
            Some(path_soffice)
        );
        assert_eq!(
            locate_soffice_with(
                None,
                Some(dir.path().join("empty").as_os_str()),
                std::slice::from_ref(&candidate),
            ),
            Some(candidate)
        );
    }

    #[test]
    fn extract_without_soffice_returns_readable_error() {
        if locate_soffice().is_some() {
            // 已安装 LibreOffice 的环境由 `converts_real_doc_when_soffice_is_available` 覆盖。
            return;
        }
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = dir.path().join("old.doc");
        std::fs::write(&path, b"\xD0\xCF\x11\xE0").expect("写入测试文件失败");

        let error = extract(&path, DocumentFormat::Doc).expect_err("缺少 soffice 应失败");
        assert!(matches!(&error, AppError::Document(_)), "{error}");
        let message = error.to_string();
        assert!(message.contains("LibreOffice"), "{message}");
        assert!(message.contains("soffice"), "{message}");
        assert!(message.contains("未检测到"), "{message}");
    }

    #[test]
    #[ignore = "需要本机安装 LibreOffice；未安装时测试内部会直接跳过"]
    fn converts_real_doc_when_soffice_is_available() {
        let Some(soffice) = locate_soffice() else {
            eprintln!("未检测到 soffice，跳过真实转换测试");
            return;
        };
        let dir = TempDir::new().expect("创建临时目录失败");
        let source_docx = create_minimal_docx(&dir);
        let converted_doc =
            run_conversion(&soffice, "doc", dir.path(), &source_docx).expect("docx 转 doc 失败");
        assert!(converted_doc.is_file());

        let material = extract(&converted_doc, DocumentFormat::Doc).expect("提取 doc 失败");
        assert_eq!(material.format, DocumentFormat::Doc);
        assert_eq!(material.source_path, converted_doc.display().to_string());
        assert!(
            material
                .texts
                .iter()
                .any(|section| section.text.contains("转换测试文本")),
            "{:?}",
            material.texts
        );
        assert!(
            material
                .warnings
                .iter()
                .any(|warning| warning.contains(CONVERTED_WARNING)),
            "{:?}",
            material.warnings
        );
    }

    /// 构造一个仅含一段正文的最小 docx，供 ignored 测试先转成 .doc。
    fn create_minimal_docx(dir: &TempDir) -> PathBuf {
        let path = dir.path().join("source.docx");
        let file = std::fs::File::create(&path).expect("创建 docx 失败");
        let mut writer = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default();
        let entries: &[(&str, &[u8])] = &[
            (
                "[Content_Types].xml",
                br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>"#,
            ),
            (
                "_rels/.rels",
                br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"#,
            ),
            (
                "word/document.xml",
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>转换测试文本</w:t></w:r></w:p></w:body>
</w:document>"#
                    .as_bytes(),
            ),
        ];
        for (name, bytes) in entries {
            writer
                .start_file(*name, options)
                .expect("写入 zip 条目失败");
            writer.write_all(bytes).expect("写入 zip 内容失败");
        }
        writer.finish().expect("完成 zip 写入失败");
        path
    }
}
