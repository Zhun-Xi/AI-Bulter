import { open } from "@tauri-apps/plugin-dialog";
import { invokeCommand, isTauriEnv } from "@/api/transport";
import type { DocumentPickResult, UploadedDocument } from "@/types/domain";

/**
 * 纯文本类扩展名；与 Rust 端 `ingest/document/mod.rs` 的分派表、以及 ZCode
 * 的 `isTextLikePath` 保持一致，避免三处口径漂移。
 */
const TEXT_EXTENSIONS = [
  "cjs",
  "conf",
  "cpp",
  "cs",
  "css",
  "csv",
  "go",
  "h",
  "hpp",
  "html",
  "ini",
  "java",
  "js",
  "json",
  "jsx",
  "log",
  "md",
  "mjs",
  "py",
  "rs",
  "sh",
  "sql",
  "toml",
  "ts",
  "tsx",
  "txt",
  "xml",
  "yaml",
  "yml",
];

/** 桌面端可解析的文档格式；与文件对话框筛选规则保持一致。 */
const DOCUMENT_EXTENSIONS = [
  "docx",
  "pptx",
  "xlsx",
  "ods",
  "pdf",
  "doc",
  "ppt",
  ...TEXT_EXTENSIONS,
];
/** 纯图片附件（「图片」来源严格只选图片，不含视频）。 */
const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "webp", "gif"];
/** 图片/视频附件；直接读取字节交给多模态消息体，不做文本提取。 */
const MEDIA_EXTENSIONS = [...IMAGE_EXTENSIONS, "mp4", "webm", "mov"];

/** 浏览器预览只做纯文本读取。 */
const BROWSER_IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif"]);

/** 浏览器预览能直接 `file.text()` 的扩展名；与 TEXT_EXTENSIONS 同源。 */
const BROWSER_TEXT_EXTENSIONS = new Set(TEXT_EXTENSIONS);

/** Android 原生选择桥回传的一个文件；path 是复制到应用私有目录后的真实路径。 */
interface PickedFile {
  name: string;
  path: string;
}

interface AttachmentPickPayload {
  files: PickedFile[];
  error: string | null;
}

interface AttachmentPickBridge {
  /** 传扩展名数组的 JSON；"*" 表示任意文件。 */
  pick(extensionsJson: string, multiple: boolean): void;
  /**
   * 打开系统相册（照片选择器）只选图片；成功时走与 pick 相同的回调。
   * 旧版原生桥没有这个方法时，调用方退回 pick 并只传图片扩展名。
   */
  pickImages?(multiple: boolean): void;
  /** 打开系统相机拍一张；成功时走与 pick 相同的回调。桌面端没有这个方法。 */
  capture?(): void;
}

/** 附件的三种来源：加号点开后的矮抽屉。 */
export type AttachmentSource = "file" | "image" | "camera";

/** 相机桥是否存在（Android 才有）。 */
export function canCapturePhoto(): boolean {
  return typeof window.aiBulterAttachments?.capture === "function";
}

declare global {
  interface Window {
    aiBulterAttachments?: AttachmentPickBridge;
    __aiBulterAttachmentsPicked?: (payload: AttachmentPickPayload) => void;
  }
}

/** 用户在选择器里停留的上限；超时按取消处理，避免回调永久悬挂。 */
const ATTACHMENT_PICK_TIMEOUT_MS = 5 * 60 * 1000;

export interface PickFileOptions {
  /** 送到 Android 原生桥的扩展名；"*" 表示任意文件。 */
  extensions: string[];
  multiple: boolean;
  /** 桌面端对话框的分组筛选；不传时用 extensions 生成单一分组。 */
  filters?: { name: string; extensions: string[] }[];
}

/**
 * 弹系统文件选择器并拿回可被后端读取的本地绝对路径。
 *
 * - Android：plugin-dialog 走 ACTION_GET_CONTENT，只给 content:// URI，Rust 读不了；
 *   改走原生桥，由 MainActivity 复制到应用私有目录后回传真实路径。
 * - 桌面：直接用 plugin-dialog，返回的就是路径。
 *
 * 用户取消时返回空数组。
 */
export async function pick_file_paths(options: PickFileOptions): Promise<PickedFile[]> {
  const { extensions, multiple, filters } = options;
  if (typeof window.aiBulterAttachments?.pick === "function") {
    return pickWithFilePickerBridge(extensions, multiple);
  }
  const selected = await open({
    multiple,
    filters: filters ?? [{ name: "可选文件", extensions }],
  });
  const paths = Array.isArray(selected) ? selected : selected ? [selected] : [];
  return paths.map((path) => ({
    name: path.split(/[\\/]/).pop() ?? path,
    path,
  }));
}

/**
 * 原生桥是一次性回调：拿到结果或超时后立即解绑。
 * `start` 负责触发原生选择动作（文件选择器 / 相册 / 相机）。
 */
function pickWithNativeBridge(start: () => void): Promise<PickedFile[]> {
  return new Promise((resolve, reject) => {
    let is_settled = false;
    const finish = (action: () => void): void => {
      if (is_settled) {
        return;
      }
      is_settled = true;
      window.clearTimeout(timer);
      delete window.__aiBulterAttachmentsPicked;
      action();
    };
    const timer = window.setTimeout(
      () => finish(() => resolve([])),
      ATTACHMENT_PICK_TIMEOUT_MS,
    );
    window.__aiBulterAttachmentsPicked = (payload) => {
      finish(() => {
        if (payload.error) {
          reject(new Error(payload.error));
          return;
        }
        resolve(payload.files ?? []);
      });
    };
    start();
  });
}

function pickWithFilePickerBridge(
  extensions: string[],
  multiple: boolean,
): Promise<PickedFile[]> {
  return pickWithNativeBridge(() =>
    window.aiBulterAttachments?.pick(JSON.stringify(extensions), multiple),
  );
}

function pickImagesWithNativeBridge(multiple: boolean): Promise<PickedFile[]> {
  return pickWithNativeBridge(() => window.aiBulterAttachments?.pickImages?.(multiple));
}

function bytes_to_base64(bytes: Uint8Array): string {
  let binary = "";
  const chunk_size = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk_size) {
    const chunk = bytes.subarray(offset, offset + chunk_size);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function read_extension(name: string): string {
  const index = name.lastIndexOf(".");
  return index >= 0 ? name.slice(index + 1).toLowerCase() : "";
}

async function extract_path(path: string): Promise<UploadedDocument> {
  return invokeCommand<UploadedDocument>("extract_document_for_upload", { path });
}

export async function extract_document_paths(
  paths: string[],
  /** 与 paths 对齐的展示名；原生桥回传的名字不含内部 uuid 前缀，优先用它。 */
  names?: string[],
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
    const name = names?.[index] ?? path.split(/[\\/]/).pop() ?? path;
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
    const mime_type = file.type || `image/${extension === "jpg" ? "jpeg" : extension}`;
    const data_base64 = bytes_to_base64(bytes);
    return {
      name: file.name,
      text: "",
      warnings: [],
      sourcePath: null,
      kind: "image",
      mimeType: mime_type,
      dataBase64: data_base64,
      previewUrl: `data:${mime_type};base64,${data_base64}`,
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

/**
 * 读取剪贴板里的文件。桌面端没有本地路径，逐个把字节交给后端落盘再解析；
 * 浏览器预览继续走内存读取。
 */
export async function read_clipboard_files(
  files: File[],
  display_names: string[],
): Promise<DocumentPickResult> {
  const documents: UploadedDocument[] = [];
  const failures: DocumentPickResult["failures"] = [];
  if (isTauriEnv()) {
    const results = await Promise.allSettled(
      files.map(async (file, index) => {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const name = display_names[index] ?? file.name ?? "粘贴的文件";
        return invokeCommand<UploadedDocument>("store_pasted_attachment", {
          name,
          dataBase64: bytes_to_base64(bytes),
        });
      }),
    );
    results.forEach((result, index) => {
      if (result.status === "fulfilled") {
        documents.push(result.value);
        return;
      }
      failures.push({
        name: display_names[index] ?? files[index].name ?? "粘贴的文件",
        message: result.reason instanceof Error ? result.reason.message : "读取剪贴板文件失败",
      });
    });
    return { documents, failures };
  }
  const results = await Promise.allSettled(
    files.map((file, index) => {
      // 剪贴板里的 File 可能没有可用文件名（如 blob）；用已生成的展示名补全扩展名再读。
      const display_name = display_names[index] ?? file.name ?? "粘贴的文件";
      const named =
        display_name && display_name !== file.name
          ? new File([file], display_name, { type: file.type, lastModified: file.lastModified })
          : file;
      return read_browser_file(named);
    }),
  );
  results.forEach((result, index) => {
    if (result.status === "fulfilled") {
      documents.push(result.value);
      return;
    }
    failures.push({
      name: display_names[index] ?? files[index].name ?? "粘贴的文件",
      message: result.reason instanceof Error ? result.reason.message : "读取文件失败",
    });
  });
  return { documents, failures };
}

function pick_browser_files(images_only: boolean): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    const extensions = images_only
      ? [...BROWSER_IMAGE_EXTENSIONS]
      : [...BROWSER_TEXT_EXTENSIONS, ...BROWSER_IMAGE_EXTENSIONS];
    input.accept = extensions.map((extension) => `.${extension}`).join(",");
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
 * 按来源取附件并解析成可发送的文档。
 *
 * - `file`：文档与媒体，全部分组可选；
 * - `image`：只选图片；Android 走系统相册选择器（HEIC 由原生转成 JPEG），
 *   桌面端与旧版原生桥退回文件对话框且只筛图片扩展名；
 * - `camera`：调原生相机桥拍一张（Android 才有，桌面端调用方应先判 `canCapturePhoto`）。
 *
 * `on_extract_start` 只在确实选到文件、即将开始解析时调用：
 * 用户取消选择时不会进入解析态，避免输入区被无端禁用。
 */
export async function pick_documents(
  on_extract_start?: () => void,
  source: AttachmentSource = "file",
): Promise<DocumentPickResult> {
  if (isTauriEnv()) {
    let picked: PickedFile[];
    if (source === "camera") {
      picked = await captureWithNativeBridge();
    } else if (
      source === "image" &&
      typeof window.aiBulterAttachments?.pickImages === "function"
    ) {
      picked = await pickImagesWithNativeBridge(true);
    } else {
      picked = await pick_file_paths({
        extensions: source === "image" ? IMAGE_EXTENSIONS : ["*"],
        multiple: true,
        filters:
          source === "image"
            ? [{ name: "图片", extensions: IMAGE_EXTENSIONS }]
            : [
                {
                  name: "文档与媒体",
                  extensions: [...DOCUMENT_EXTENSIONS, ...MEDIA_EXTENSIONS],
                },
                {
                  name: "Office 与 PDF",
                  extensions: ["docx", "pptx", "xlsx", "ods", "pdf", "doc", "ppt"],
                },
                { name: "文本文件", extensions: TEXT_EXTENSIONS },
                { name: "图片/视频", extensions: MEDIA_EXTENSIONS },
              ],
      });
    }
    if (picked.length === 0) {
      return { documents: [], failures: [] };
    }
    on_extract_start?.();
    return extract_document_paths(
      picked.map((file) => file.path),
      // 原生桥回传的是原始文件名；从路径推会带上复制时加的 uuid 前缀。
      picked.map((file) => file.name),
    );
  }
  // 浏览器预览没有系统相机：拍摄退回为选一张图片。
  const files = await pick_browser_files(source === "image" || source === "camera");
  if (files.length === 0) {
    return { documents: [], failures: [] };
  }
  on_extract_start?.();
  return read_browser_files(files);
}

/** 调原生相机桥拍一张；桥不存在时返回空数组（调用方按取消处理）。 */
function captureWithNativeBridge(): Promise<PickedFile[]> {
  const bridge = window.aiBulterAttachments;
  if (typeof bridge?.capture !== "function") {
    return Promise.resolve([]);
  }
  return pickWithNativeBridge(() => bridge.capture?.());
}
