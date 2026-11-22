import { invokeCommand, isTauriEnv } from "@/api/transport";
import type { DocumentPickResult, UploadedDocument } from "@/types/domain";

/** 桌面端可解析的文档格式。 */
const DOCUMENT_EXTENSIONS = [
  "doc",
  "docx",
  "ppt",
  "pptx",
  "xls",
  "xlsx",
  "ods",
  "pdf",
];

/** 浏览器预览只做纯文本读取。 */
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
  if (!BROWSER_TEXT_EXTENSIONS.has(extension)) {
    throw new Error("浏览器预览仅支持文本文件，桌面端可解析 Office/PDF");
  }
  const text = await file.text();
  return { name: file.name, text, warnings: [] };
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
    input.accept = Array.from(BROWSER_TEXT_EXTENSIONS)
      .map((extension) => `.${extension}`)
      .join(",");
    input.style.display = "none";
    document.body.appendChild(input);
    let settled = false;
    const finish = (files: File[]): void => {
      if (settled) {
        return;
      }
      settled = true;
      input.remove();
      resolve(files);
    };
    input.addEventListener("change", () => {
      finish(Array.from(input.files ?? []));
    });
    input.addEventListener("cancel", () => finish([]));
    input.click();
  });
}

/** 桌面端走系统文件对话框；浏览器预览走隐藏 file input。 */
export async function pick_documents(): Promise<DocumentPickResult> {
  if (isTauriEnv()) {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({
      multiple: true,
      filters: [{ name: "文档", extensions: DOCUMENT_EXTENSIONS }],
    });
    const paths = Array.isArray(selected) ? selected : selected ? [selected] : [];
    return extract_document_paths(paths);
  }
  return read_browser_files(await pick_browser_files());
}
