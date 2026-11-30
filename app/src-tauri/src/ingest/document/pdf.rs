//! PDF 按页文本与页面图提取，只依赖 `hayro` 一条解析链路。
//!
//! 文本与页面图共用同一个 `Pdf` 句柄：
//! - 文本：自建 [`TextCollector`]（实现 `hayro_interpret::Device`）接收字形回调，
//!   逐字形取 Unicode，并按位置推断空格与换行；
//! - 页面图：`hayro` 官方 `render()` 光栅化为 PNG。
//!
//! 为什么不用 `pdf-extract`：它遇到非 `Identity-H` 的预定义 CMap
//! （中文 PDF 常见的 `UniGB-UTF16-H` 等）会直接 `panic!`，而 `hayro` 走
//! `hayro-cmap` 内嵌的 61 个预定义 CMap，能真正把中文还原成 Unicode。
//!
//! 扫描件没有文本层属于正常情况：文本 section 为空字符串，页面图照常返回，
//! 只额外写一条 warning，交由后续多模态模型直接读图。

use std::path::Path;

use hayro::hayro_interpret::font::GlyphRun;
use hayro::hayro_interpret::hayro_cmap::BfString;
use hayro::hayro_interpret::util::RectExt;
use hayro::hayro_interpret::{
    BlendMode, ClipPath, Context, Device, DrawMode, DrawProps, Image, ImageDrawProps,
    InterpreterCache, InterpreterSettings, SoftMask, interpret_page,
};
use hayro::hayro_syntax::page::Page;
use hayro::hayro_syntax::{LoadPdfError, Pdf};
use hayro::kurbo::{Affine, BezPath};
use hayro::{PixmapSettings, RenderCache, RenderSettings, render};

use super::{
    DocumentFormat, DocumentImage, DocumentMaterial, DocumentTextSection, MAX_PDF_PAGES_RENDERED,
};
use crate::error::{AppError, AppResult};

/// 页面渲染缩放比例；1.5 在清晰度与内存占用之间取平衡。
const RENDER_SCALE: f32 = 1.5;
/// PDF 没有可用文本层时的提示。
const SCANNED_PDF_WARNING: &str = "未检测到文本层，可能为扫描件";
/// 同一行内两个字形水平间距超过「字宽 × 该倍数」时补一个空格。
const SPACE_GAP_RATIO: f64 = 0.25;
/// 换行判定：垂直位移超过「字高 × 该比例」视为换行。
const LINE_BREAK_RATIO: f64 = 1.5;

/// 提取 PDF：逐页取文本，并把前 [`MAX_PDF_PAGES_RENDERED`] 页渲染为 PNG。
pub(crate) fn extract(path: &Path, format: DocumentFormat) -> AppResult<DocumentMaterial> {
    let bytes = std::fs::read(path)
        .map_err(|err| AppError::Document(format!("读取 PDF 失败（{}）: {err}", path.display())))?;

    let mut warnings = Vec::new();
    let pdf = Pdf::new(bytes).map_err(|err| match err {
        LoadPdfError::Decryption(_) => AppError::Document("PDF 已加密，暂不支持".into()),
        LoadPdfError::Invalid => AppError::Document("PDF 结构损坏或无法解析".into()),
    })?;

    let texts = extract_page_texts(&pdf);
    if texts.iter().all(|section| section.text.trim().is_empty()) {
        warnings.push(SCANNED_PDF_WARNING.to_string());
    }

    let images = render_page_images(&pdf, MAX_PDF_PAGES_RENDERED, &mut warnings)?;

    Ok(DocumentMaterial {
        source_path: path.display().to_string(),
        format,
        texts,
        images,
        warnings,
    })
}

/// 按页提取文本。
///
/// 单页解析失败不中断整份文档：该页留空文本并记一条 warning，
/// 其余页与页面图照常返回。这样即使某页字体异常，扫描件兜底（读页面图）
/// 依然有效。
fn extract_page_texts(pdf: &Pdf) -> Vec<DocumentTextSection> {
    let cache = InterpreterCache::new();
    let settings = InterpreterSettings::default();

    pdf.pages()
        .iter()
        .enumerate()
        .map(|(index, page)| {
            let text = collect_page_text(page, &cache, &settings);
            DocumentTextSection {
                index,
                label: Some(format!("第 {} 页", index + 1)),
                text,
            }
        })
        .collect()
}

/// 解释单页的内容流，把字形还原成文本。
///
/// 解释器对单个页面可能 panic（字体表损坏等），这里兜住并退化为空文本，
/// 避免整份 PDF 因一页异常而不可用。
fn collect_page_text<'a>(
    page: &Page<'a>,
    cache: &InterpreterCache<'a>,
    settings: &InterpreterSettings,
) -> String {
    let crop_box = page.intersected_crop_box().to_kurbo();
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let mut context = Context::new(
            Affine::IDENTITY,
            crop_box,
            cache,
            page.xref(),
            settings.clone(),
        );
        let mut collector = TextCollector::default();
        interpret_page(page, &mut context, &mut collector);
        collector.finish()
    }));

    match outcome {
        Ok(text) => text,
        Err(payload) => {
            tracing::warn!(
                reason = %panic_reason(payload.as_ref()),
                "PDF 页面文本解释失败，该页文本留空"
            );
            String::new()
        }
    }
}

/// panic 载荷转字符串，仅用于日志。
fn panic_reason(payload: &(dyn std::any::Any + Send)) -> String {
    if let Some(text) = payload.downcast_ref::<&str>() {
        return (*text).to_string();
    }
    if let Some(text) = payload.downcast_ref::<String>() {
        return text.clone();
    }
    "未知原因".to_string()
}

/// 只收集文字的设备：忽略所有绘制指令，只处理字形。
///
/// `hayro` 的 `Device` 是绘制回调协议，文本抽取只需要 `draw_glyph_run`；
/// 其余方法实现为空，因此不会产生任何光栅化开销。
#[derive(Default)]
struct TextCollector {
    lines: Vec<String>,
    current: String,
    /// 上一个字形的 (右边缘 x, 基线 y, 字宽, 字高)，单位为页面坐标。
    previous: Option<GlyphMetrics>,
}

/// 一个字形在页面坐标下的度量，用于推断空格与换行。
#[derive(Clone, Copy)]
struct GlyphMetrics {
    right: f64,
    baseline: f64,
    width: f64,
    height: f64,
}

impl TextCollector {
    fn finish(mut self) -> String {
        self.flush_line();
        self.lines.join("\n")
    }

    fn flush_line(&mut self) {
        if !self.current.is_empty() {
            self.lines.push(std::mem::take(&mut self.current));
        }
    }

    /// 追加一个字形；根据与上一个字形的相对位置决定是否补空格或换行。
    ///
    /// `is_first_in_run` 为 true 表示这是新一段排版（新的 Tj/TJ 操作），
    /// 此时才可能真的存在词间距；同一 run 内的字形是连续排好的，不补空格。
    fn push_glyph(&mut self, text: &str, metrics: GlyphMetrics, is_first_in_run: bool) {
        if let Some(previous) = self.previous {
            // 垂直方向明显下移 → 换行。PDF 的 y 轴向上，所以新行 baseline 更小。
            let drop = previous.baseline - metrics.baseline;
            let line_height = previous.height.max(metrics.height).max(1.0);
            if drop.abs() > line_height * LINE_BREAK_RATIO {
                self.flush_line();
            } else if is_first_in_run {
                // 同一行、跨 run：横向间距明显时补一个空格。
                let gap = metrics.left() - previous.right;
                let threshold = previous.width.max(metrics.width).max(1.0) * SPACE_GAP_RATIO;
                if gap > threshold && !self.current.ends_with(' ') {
                    self.current.push(' ');
                }
            }
        }
        self.current.push_str(text);
        self.previous = Some(metrics);
    }
}

impl GlyphMetrics {
    fn left(&self) -> f64 {
        self.right - self.width
    }
}

impl<'a> Device<'a> for TextCollector {
    fn draw_path(&mut self, _: &BezPath, _: DrawProps<'a>, _: &DrawMode) {}

    fn push_clip_path(&mut self, _: &ClipPath) {}

    fn push_transparency_group(
        &mut self,
        _: f32,
        _: Option<SoftMask<'a>>,
        _: BlendMode,
    ) {
    }

    fn draw_glyph_run(
        &mut self,
        glyph_run: &GlyphRun<'_, 'a>,
        _: DrawProps<'a>,
        _: &DrawMode,
    ) {
        // 同一次 run 内的字形是排版引擎按顺序排好的，字间不需要补空格；
        // run 与 run 之间才可能出现真实的词间距（不同的 Tj/TJ 段）。
        let mut is_first_in_run = true;
        for glyph in glyph_run.glyphs() {
            let Some(unicode) = glyph.as_unicode() else {
                // 无 ToUnicode 且无可用 CMap 的字体：跳过该字形，
                // 不写占位符，避免输出一屏乱码。
                is_first_in_run = false;
                continue;
            };
            let text = match unicode {
                BfString::Char(character) => character.to_string(),
                BfString::String(value) => value,
            };
            if text.is_empty() {
                is_first_in_run = false;
                continue;
            }

            // transform 把字形从文本空间放到页面空间；只用于判断换行与跨 run 间距。
            let coeffs = glyph.transform().as_coeffs();
            let scale = coeffs[0].abs().max(coeffs[3].abs()).max(1.0);
            let metrics = GlyphMetrics {
                right: coeffs[4] + scale,
                baseline: coeffs[5],
                width: scale,
                height: scale,
            };
            self.push_glyph(&text, metrics, is_first_in_run);
            is_first_in_run = false;
        }
    }

    fn draw_image(&mut self, _: Image<'a, '_>, _: ImageDrawProps<'a>) {}

    fn pop_clip(&mut self) {}

    fn pop_transparency_group(&mut self) {}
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
        let rendered = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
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
            "未提取到期望文本：{:?}",
            material.texts[0].text
        );

        assert_eq!(material.images.len(), 1);
        let image = &material.images[0];
        assert_eq!(image.id, "img-1");
        assert_eq!(image.section_index, Some(0));
        assert_eq!(image.file_name, "page-1.png");
        assert_eq!(image.mime_type, "image/png");
        assert!(image.bytes.starts_with(b"\x89PNG"), "不是 PNG 字节");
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
    fn multiple_pages_produce_one_section_each() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = write_pdf(
            &dir,
            "two.pdf",
            &build_pdf(&[TEXT_CONTENT, "(Second Page) Tj"]),
        );

        let material = extract(&path, DocumentFormat::Pdf).expect("提取 PDF 失败");

        assert_eq!(material.texts.len(), 2);
        assert_eq!(material.texts[0].label.as_deref(), Some("第 1 页"));
        assert_eq!(material.texts[1].label.as_deref(), Some("第 2 页"));
        assert!(material.texts[0].text.contains("Hello PDF"));
    }

    /// 真实中文 PDF（`UniGB-UTF16-H` 预定义 CMap、不嵌字体）必须能提取出中文。
    ///
    /// 这条用例是替换 pdf-extract 的验收依据：旧实现在这里会 panic。
    /// 夹具不存在时跳过，避免 CI 上因缺少二进制文件而失败。
    #[test]
    fn extracts_chinese_text_from_predefined_cmap_pdf() {
        let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/cn_simplified.pdf");
        if !fixture.is_file() {
            eprintln!("跳过：缺少中文 PDF 夹具 {}", fixture.display());
            return;
        }

        let material =
            extract(&fixture, DocumentFormat::Pdf).expect("中文 PDF 不应再失败");
        let joined: String = material
            .texts
            .iter()
            .map(|section| section.text.as_str())
            .collect::<Vec<_>>()
            .join("
");

        assert!(
            joined.contains("合同"),
            "应提取出中文正文，实际得到：{joined:?}"
        );
        assert!(
            joined.contains("HT-2026-0871"),
            "应提取出编号，实际得到：{joined:?}"
        );
    }

    #[test]
    fn glyph_metrics_derive_left_edge() {
        let metrics = GlyphMetrics {
            right: 10.0,
            baseline: 5.0,
            width: 4.0,
            height: 4.0,
        };
        assert!((metrics.left() - 6.0).abs() < 1e-9);
    }

    #[test]
    fn text_collector_inserts_space_on_wide_gap() {
        let mut collector = TextCollector::default();
        collector.push_glyph(
            "A",
            GlyphMetrics {
                right: 10.0,
                baseline: 0.0,
                width: 10.0,
                height: 10.0,
            },
            true,
        );
        // 下一字形左边缘在 20（间距 10 > 10×0.25）→ 应补空格。
        collector.push_glyph(
            "B",
            GlyphMetrics {
                right: 30.0,
                baseline: 0.0,
                width: 10.0,
                height: 10.0,
            },
            true,
        );
        assert_eq!(collector.finish(), "A B");
    }

    #[test]
    fn text_collector_breaks_line_on_vertical_drop() {
        let mut collector = TextCollector::default();
        collector.push_glyph(
            "上",
            GlyphMetrics {
                right: 10.0,
                baseline: 100.0,
                width: 10.0,
                height: 10.0,
            },
            true,
        );
        // 基线大幅下移 → 换行。
        collector.push_glyph(
            "下",
            GlyphMetrics {
                right: 10.0,
                baseline: 70.0,
                width: 10.0,
                height: 10.0,
            },
            true,
        );
        assert_eq!(collector.finish(), "上\n下");
    }
}
