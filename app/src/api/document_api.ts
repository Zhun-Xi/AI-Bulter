import { open } from "@tauri-apps/plugin-dialog";
import { invokeCommand, isTauriEnv } from "@/api/transport";
import type { DocumentPickResult, UploadedDocument } from "@/types/domain";

/** 桌面端可解析的文档格式；与文件对话框筛选规则保持一致。 */
const DOCUMENT_EXTENSIONS = ["docx", "pptx", "xlsx", "ods", "pdf", "doc", "ppt"];
/** 图片/视频附件；直接读取字节交给多模态消息体，不做文本提取。 */
const MEDIA_EXTENSIONS = ["png", "jpg", "jpeg", "webp", "gif", "mp4", "webm", "mov"];

/** 浏览器预览只做纯文本读取。 */
const BROWSER_IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif"]);

const BROWSER_TEXT_EXTENSIONS = new Set([
  "txt",
  "md",
  "json",
  "csv",
  "log",
  "xml",
  "yml",
  "yaml",
]);

function read_extension(name: string): string {
  const index = name.lastIndexOf(".");
  return index >= 0 ? name.slice(index + 1).toLowerCase() : "";
}

async function extract_path(path: string): Promise<UploadedDocument> {
  return invokeCommand<UploadedDocument>("extract_document_for_upload", { path });
}

export async function extract_document_paths(
  paths: string[],
): Promise<DocumentPickResult> {
  const documents: UploadedDocument[] = [];
  const failures: DocumentPickResult["failures"] = [];
  const results = await Promise.allSettled(paths.map((path) => extract_path(path)));
  results.forEach((result, index) => {
    if (result.status === "fulfilled") {
      documents.push(result.value);
      return;
    }
    const path = paths[index];
    const name = path.split(/[\\/]/).pop() ?? path;
    failures.push({
      name,
      message: result.reason instanceof Error ? result.reason.message : "解析文件失败",
    });
  });
  return { documents, failures };
}

async function read_browser_file(file: File): Promise<UploadedDocument> {
  const extension = read_extension(file.name);
  // 浏览器预览支持图片：读成 base64，随消息走多模态；视频与 Office 仍需桌面端。
  if (BROWSER_IMAGE_EXTENSIONS.has(extension)) {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (const byte of bytes) {
      binary += String.fromCharCode(byte);
    }
    const mime_type = file.type || `image/${extension === "jpg" ? "jpeg" : extension}`;
    return {
      name: file.name,
      text: "",
      warnings: [],
      sourcePath: null,
      kind: "image",
      mimeType: mime_type,
      dataBase64: btoa(binary),
    };
  }
  if (!BROWSER_TEXT_EXTENSIONS.has(extension)) {
    throw new Error("浏览器预览仅支持文本与图片，桌面端可解析 Office/PDF/视频");
  }
  const text = await file.text();
  return { name: file.name, text, warnings: [], sourcePath: null, kind: "text" };
}

export async function read_browser_files(files: File[]): Promise<DocumentPickResult> {
  const documents: UploadedDocument[] = [];
  const failures: DocumentPickResult["failures"] = [];
  const results = await Promise.allSettled(files.map((file) => read_browser_file(file)));
  results.forEach((result, index) => {
    if (result.status === "fulfilled") {
      documents.push(result.value);
      return;
    }
    failures.push({
      name: files[index].name,
      message: result.reason instanceof Error ? result.reason.message : "读取文件失败",
    });
  });
  return { documents, failures };
}

function pick_browser_files(): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = [...BROWSER_TEXT_EXTENSIONS, ...BROWSER_IMAGE_EXTENSIONS]
      .map((extension) => `.${extension}`)
      .join(",");
    input.style.display = "none";
    document.body.appendChild(input);
    let settled = false;
    /** 对话框刚打开时可能伴随窗口焦点变化，延迟武装后再监听，避免误判为空选择。 */
    let is_focus_armed = false;
    const finish = (files: File[]): void => {
      if (settled) {
        return;
      }
      settled = true;
      window.clearTimeout(arm_timer);
      window.removeEventListener("focus", handle_window_focus);
      input.remove();
      resolve(files);
    };
    // 部分浏览器取消选择时不触发 cancel，回到页面后按当前选择收尾，避免悬空。
    function handle_window_focus(): void {
      if (!is_focus_armed) {
        return;
      }
      window.setTimeout(() => finish(Array.from(input.files ?? [])), 400);
    }
    const arm_timer = window.setTimeout(() => {
      is_focus_armed = true;
    }, 500);
    input.addEventListener("change", () => {
      finish(Array.from(input.files ?? []));
    });
    input.addEventListener("cancel", () => finish([]));
    window.addEventListener("focus", handle_window_focus);
    input.click();
  });
}

/**
 * 桌面端走系统文件对话框；浏览器预览走隐藏 file input。
 *
 * `on_extract_start` 只在确实选到文件、即将开始解析时调用：
 * 用户取消选择时不会进入解析态，避免输入区被无端禁用。
 */
export async function pick_documents(
  on_extract_start?: () => void,
): Promise<DocumentPickResult> {
  if (isTauriEnv()) {
    // 静态导入避免首次点击时再动态加载 chunk，把等待集中到系统对话框本身。
    const selected = await open({
      multiple: true,
      filters: [
        { name: "文档与媒体", extensions: [...DOCUMENT_EXTENSIONS, ...MEDIA_EXTENSIONS] },
        { name: "文档", extensions: DOCUMENT_EXTENSIONS },
        { name: "图片/视频", extensions: MEDIA_EXTENSIONS },
      ],
    });
    const paths = Array.isArray(selected) ? selected : selected ? [selected] : [];
    if (paths.length === 0) {
      return { documents: [], failures: [] };
    }
    on_extract_start?.();
    return extract_document_paths(paths);
  }
  const files = await pick_browser_files();
  if (files.length === 0) {
    return { documents: [], failures: [] };
  }
  on_extract_start?.();
  return read_browser_files(files);
}
