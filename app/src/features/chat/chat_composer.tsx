import { useEffect, useLayoutEffect, useRef, useState, type FocusEvent } from "react";
import { ArrowUp, Loader2, Plus, Square } from "lucide-react";
import type {
  ConversationAttachment,
  DocumentPickResult,
  ModelConfigView,
  UploadedDocument,
} from "@/types/domain";
import { isTauriEnv } from "@/api/transport";
import {
  extract_document_paths,
  pick_documents,
  read_browser_files,
  read_clipboard_files,
  type AttachmentSource,
} from "@/api/document_api";
import { cn } from "@/shared/lib/cn";
import { useAppStore } from "@/stores/app_store";
import { useChatStore } from "@/stores/chat_store";
import { usePointerLight } from "@/ui/motion/use_light_field";
import { LiquidGlassSurface } from "@/ui/primitives/liquid_glass";
import { AttachmentSheet } from "./attachment_sheet";
import {
  AttachmentFullscreenPreview,
  ComposerAttachmentCard,
  type FullscreenPreviewState,
} from "./attachment_tile";
import {
  flight_attachment_kind,
  remember_attachment_preview,
  resolve_attachment_preview_url,
  sort_attachments,
  unique_attachment_name,
  type AttachmentDisplayLike,
} from "./attachment_model";
import {
  ComposerEditor,
  type ComposerEditorHandle,
  type EditorDocument,
} from "./composer_editor";
import {
  cancel_message_flight,
  start_message_flight,
  useMessageFlight,
  type MessageFlightSource,
} from "./message_flight";
import type { FlightPoint } from "./message_flight_math";
import { ModelSelector, type ChatModelSelection } from "./model_selector";
import { COMPOSE_DRAFT_EVENT } from "./saved_items_card";

const MAX_ATTACHMENT_COUNT = 10;
/** 窄屏文本域单行基准高度（px），与 `size-11`（44px）按钮严格等高居中。 */
const STACKED_TEXTAREA_MIN_HEIGHT = 44;
/** 窄屏底栏与上方文本域的垂直间距（px）。 */
const STACKED_ROW_GAP = 2;
/** 收起态单行胶囊高度（px）：`size-11` 按钮 44 + 上下 `py-1.5` 内边距 12。 */
const COMPOSER_COLLAPSED_HEIGHT = STACKED_TEXTAREA_MIN_HEIGHT + 12;
/** 输入条高度过渡时长（ms）：展开/收起、附件增减与多行输入共用同一节奏。 */
const COMPOSER_HEIGHT_TRANSITION_MS = 600;
/**
 * 收起态输入层的水平平移（px）：
 * 容器左内距 8 + 「＋」44 + 间距 6 = 58，减去层自身 left: 12 = 46，
 * 再减去编辑区内部左内距 4，得 42，让光标起点正好落在「＋」按钮右侧。
 */
const COLLAPSED_TEXTAREA_OFFSET_X = 42;
/** 收起态右边缘裁剪量（px）：停在右侧发送钮（8 + 44 + 6 = 58px）左侧。 */
const COLLAPSED_TEXTAREA_CLIP_RIGHT = 88;
/** 展开态上移量（px）：底栏高度 44 + 行间距 2 = 46。 */
const EXPANDED_TEXTAREA_OFFSET_Y = -(STACKED_TEXTAREA_MIN_HEIGHT + STACKED_ROW_GAP);
/** 编辑区文本内容相对根节点的内边距（px）：px-1 / py-[10px]。 */
const TEXTAREA_PAD_X = 4;
const TEXTAREA_PAD_Y = 10;
/** 用户气泡内边距（px-4 / py-2.5），用于把飞行文字对齐到气泡文字位置。 */
const BUBBLE_PAD_X = 16;
const BUBBLE_PAD_Y = 10;

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif"]);

function read_extension(name: string): string {
  const index = name.lastIndexOf(".");
  return index >= 0 ? name.slice(index + 1).toLowerCase() : "";
}

function kind_hint_from_name(name: string): "image" | "file" {
  return IMAGE_EXTENSIONS.has(read_extension(name)) ? "image" : "file";
}

function kind_hint_from_file(file: File): "image" | "file" {
  if (file.type.startsWith("image/")) {
    return "image";
  }
  return kind_hint_from_name(file.name);
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

type DraftStatus = "pending" | "ready";

/** 输入框中的一项附件：先占位立即显示，解析完成后填入 document。 */
interface DraftAttachment {
  id: string;
  /** 展示名与提及标签；发送时同步为 document.name。 */
  name: string;
  status: DraftStatus;
  document: UploadedDocument | null;
  /** 解析前的本地预览（blob URL）；解析完成后由 document 的预览地址接管。 */
  previewUrl: string | null;
  kindHint: "image" | "file";
  origin: "pick" | "paste" | "drop";
}

interface PendingSeed {
  desired_name: string;
  kind_hint: "image" | "file";
  preview_url: string | null;
  origin: DraftAttachment["origin"];
  file?: File;
  path?: string;
}

interface PendingItem extends DraftAttachment {
  seed: PendingSeed;
}

function is_blob_url(url: string | null | undefined): url is string {
  return Boolean(url && url.startsWith("blob:"));
}

function revoke_blob_url(url: string | null | undefined): void {
  if (is_blob_url(url)) {
    URL.revokeObjectURL(url);
  }
}

function tile_attachment_of(draft: DraftAttachment): AttachmentDisplayLike {
  if (draft.status === "ready" && draft.document) {
    return {
      name: draft.document.name,
      kind: draft.document.kind,
      mimeType: draft.document.mimeType,
      sourcePath: draft.document.sourcePath,
      previewUrl: draft.document.previewUrl,
    };
  }
  return {
    name: draft.name,
    kind: draft.kindHint === "image" ? "image" : "text",
    previewUrl: draft.previewUrl,
  };
}

function preview_url_of_draft(draft: DraftAttachment): string | null {
  return resolve_attachment_preview_url(tile_attachment_of(draft));
}

function empty_editor_document(): EditorDocument {
  return { segments: [], text: "" };
}

export interface ChatComposerProps {
  is_generating: boolean;
  /** 返回 `false` 表示发送失败，此时会把内容与附件回填。 */
  on_send: (
    content: string,
    attachments: ConversationAttachment[],
  ) => boolean | Promise<boolean>;
  on_stop: () => void;
  configs: ModelConfigView[];
  selection: ChatModelSelection;
  on_selection_change: (selection: ChatModelSelection) => void;
  on_manage_configs: () => void;
  /** 发送时所在会话 id；首页新会话为 null（首条消息创建会话后由目标节点认领）。 */
  conversation_id?: string | null;
  /** 生成中允许把草稿加入「待发送」队列（step 结束后让位插入）。 */
  queue_enabled?: boolean;
  /** 同步加入队列并返回队列项 id；用于入队飞行定位目标气泡。 */
  on_queue_send?: (
    content: string,
    attachments: ConversationAttachment[],
  ) => string | null;
  /** 受控草稿；不传时使用组件内部状态。 */
  draft_text?: string;
  on_draft_change?: (text: string) => void;
}

/**
 * 对话输入条：液态玻璃大圆角胶囊。
 *
 * - 附件卡片位于胶囊内部、文本编辑区上方，按「图片在前、文件在后」排序；
 * - 编辑区支持内联 `@文件名` 提及与整块删除；
 * - 聚焦后展开为两行（上方编辑层，下方「＋ / 模型 / 发送」）；
 * - 所有附件入口（选择、粘贴、拖拽）共用同一套乐观占位与解析流程。
 */
export function ChatComposer({
  is_generating,
  on_send,
  on_stop,
  configs,
  selection,
  on_selection_change,
  on_manage_configs,
  conversation_id = null,
  queue_enabled = false,
  on_queue_send,
  draft_text,
  on_draft_change,
}: ChatComposerProps) {
  const [inner_draft, setInnerDraft] = useState("");
  const [attachments, setAttachments] = useState<DraftAttachment[]>([]);
  const [is_picking, setPicking] = useState(false);
  const [is_dragging, setDragging] = useState(false);
  const [is_sheet_open, setSheetOpen] = useState(false);
  const [is_input_focused, setInputFocused] = useState(false);
  const [is_model_menu_open, setModelMenuOpen] = useState(false);
  const [editor_layer_height, setEditorLayerHeight] = useState(STACKED_TEXTAREA_MIN_HEIGHT);
  const [preview, setPreview] = useState<FullscreenPreviewState | null>(null);

  const editor_ref = useRef<ComposerEditorHandle | null>(null);
  const editor_layer_ref = useRef<HTMLDivElement | null>(null);
  const model_slot_ref = useRef<HTMLDivElement | null>(null);
  const capsule_ref = useRef<HTMLDivElement | null>(null);
  const attachments_ref = useRef<DraftAttachment[]>([]);
  const configs_ref = useRef(configs);
  const selection_ref = useRef(selection);
  const is_generating_ref = useRef(is_generating);
  const queue_enabled_ref = useRef(queue_enabled);
  const draft_counter_ref = useRef(1);
  const paste_image_counter_ref = useRef(0);
  const last_editor_text_ref = useRef("");
  /**
   * 触控 Safari 点按按钮时按钮不一定拿焦点，编辑区会先触发 blur(relatedTarget=null)。
   * 记录指针是否正按在模型选择器上，避免点开菜单前闪一下收起。
   */
  const is_pressing_model_ref = useRef(false);
  /** 系统文件对话框是否已打开；用于拦住重复触发。 */
  const is_picking_ref = useRef(false);
  /** 同一次发送尚未返回（含失败回填）时拦住重复 Enter/点击。 */
  const is_submitting_ref = useRef(false);
  const pushToast = useAppStore((state) => state.pushToast);
  // 飞行过渡期间隐藏 placeholder：幽灵文字还停在输入框原位，避免和 placeholder 重影。
  const active_flight = useMessageFlight();
  const plus_light = usePointerLight({ intensity: 0.85 });
  const send_light = usePointerLight({ intensity: 0.9 });

  configs_ref.current = configs;
  selection_ref.current = selection;
  is_generating_ref.current = is_generating;
  queue_enabled_ref.current = queue_enabled;

  /**
   * 桌面与移动端统一采用单行胶囊 ↔ 两行输入态切换：
   * 未聚焦且无文字/附件时为单行，聚焦后展开为两行并显露模型选择器。
   * DOM 不拆分重挂载，编辑区全程保留焦点与原生光标，只用 transform 平滑位移。
   */
  const is_stacked = true;
  const is_controlled = draft_text !== undefined;
  const draft = is_controlled ? draft_text : inner_draft;
  const trimmed = draft.trim();
  const ordered_attachments = sort_attachments(
    attachments,
    (item) => (item.status === "ready" ? item.document?.kind : item.kindHint),
  );
  const is_extracting = attachments.some((item) => item.status === "pending");
  const ready_drafts = ordered_attachments.filter(
    (item): item is DraftAttachment & { document: UploadedDocument } =>
      item.status === "ready" && item.document !== null,
  );
  const has_content = draft.length > 0 || attachments.length > 0;
  const is_composer_expanded = is_input_focused || is_model_menu_open || has_content;
  const has_model_config = configs.length > 0;
  const needs_model_config =
    !has_model_config && (Boolean(trimmed) || attachments.length > 0);
  const is_queue_mode = queue_enabled && is_generating && Boolean(on_queue_send);
  const can_queue =
    (Boolean(trimmed) || ready_drafts.length > 0) &&
    !is_extracting &&
    !needs_model_config;
  const can_send =
    (Boolean(trimmed) || ready_drafts.length > 0) &&
    !is_extracting &&
    (!is_generating || is_queue_mode);
  const attachments_blocked = is_extracting || (is_generating && !queue_enabled);
  // 根容器始终给出明确高度，展开/收起、附件增减与多行输入都通过 height 过渡平滑改变胶囊高度。
  const composer_height = is_composer_expanded
    ? COMPOSER_COLLAPSED_HEIGHT + STACKED_ROW_GAP + editor_layer_height
    : COMPOSER_COLLAPSED_HEIGHT;

  function next_draft_id(): string {
    const id = `draft_${Date.now().toString(36)}_${draft_counter_ref.current}`;
    draft_counter_ref.current += 1;
    return id;
  }

  function updateDraft(next: string): void {
    if (is_controlled) {
      on_draft_change?.(next);
      return;
    }
    setInnerDraft(next);
  }

  function handleEditorChange(text: string): void {
    last_editor_text_ref.current = text;
    updateDraft(text);
  }

  function set_draft_attachments(
    updater:
      | DraftAttachment[]
      | ((previous: DraftAttachment[]) => DraftAttachment[]),
  ): void {
    const previous = attachments_ref.current;
    const next = typeof updater === "function" ? updater(previous) : updater;
    attachments_ref.current = next;
    setAttachments(next);
  }

  /**
   * 按当前选中模型声明的输入类型过滤附件。
   * 模型未声明任何输入类型时按「只支持文本」处理；被拦下的附件逐个提示。
   */
  function filterByModelCapability(documents: UploadedDocument[]): UploadedDocument[] {
    const current_configs = configs_ref.current;
    const current_selection = selection_ref.current;
    const config =
      current_configs.find((item) => item.id === current_selection.config_id) ??
      current_configs[0];
    const model =
      current_selection.model ?? config?.models?.[0] ?? config?.model ?? null;
    if (!config || !model) {
      return documents;
    }
    const input_types =
      config.modelSettings?.[model]?.inputTypes ?? (["text"] as const);
    const can = (value: string): boolean => input_types.includes(value as never);
    return documents.filter((document) => {
      const kind = document.kind ?? "text";
      if (kind === "image") {
        if (can("image")) {
          return true;
        }
        pushToast(`${document.name}：模型 ${model} 未声明支持图片输入`, "error");
        return false;
      }
      if (kind === "video") {
        if (can("video")) {
          return true;
        }
        pushToast(`${document.name}：模型 ${model} 未声明支持视频输入`, "error");
        return false;
      }
      const is_pdf = document.name.toLowerCase().endsWith(".pdf");
      if (is_pdf ? can("pdf") || can("text") : can("text")) {
        if ((document.images?.length ?? 0) > 0 && !can("image")) {
          pushToast(
            `${document.name}：模型 ${model} 未声明支持图片输入，文档内 ${
              document.images?.length ?? 0
            } 张图片将只以文件名与页码说明呈现`,
            "info",
          );
        }
        return true;
      }
      pushToast(
        `${document.name}：模型 ${model} 未声明支持${is_pdf ? " PDF" : "文档"}输入`,
        "error",
      );
      return false;
    });
  }

  function report_pick_failures(result: DocumentPickResult): void {
    if (result.failures.length > 0) {
      const message = result.failures
        .slice(0, 2)
        .map((failure) => `${failure.name}：${failure.message}`)
        .join("；");
      pushToast(message, "error");
    }
    for (const document of result.documents) {
      for (const warning of document.warnings) {
        pushToast(`${document.name}：${warning}`, "info");
      }
    }
  }

  /** 直接把已解析文档放入附件列表（加号选择器路径）。 */
  function append_ready_documents(documents: UploadedDocument[]): void {
    const previous = attachments_ref.current;
    const slots = MAX_ATTACHMENT_COUNT - previous.length;
    if (slots <= 0) {
      pushToast(`单条消息最多携带 ${MAX_ATTACHMENT_COUNT} 个附件`, "error");
      return;
    }
    const accepted = documents.slice(0, slots);
    if (documents.length > slots) {
      pushToast(`单条消息最多携带 ${MAX_ATTACHMENT_COUNT} 个附件`, "error");
    }
    const names = previous.map((item) => item.name);
    const next: DraftAttachment[] = accepted.map((document) => {
      const name = unique_attachment_name(document.name, names);
      names.push(name);
      const named = { ...document, name };
      if (named.kind === "image") {
        remember_attachment_preview(name, named.previewUrl);
      }
      return {
        id: next_draft_id(),
        name,
        status: "ready",
        document: named,
        previewUrl: null,
        kindHint: named.kind === "image" ? "image" : "file",
        origin: "pick",
      };
    });
    set_draft_attachments([...previous, ...next]);
  }

  function applyPickResult(result: DocumentPickResult): void {
    report_pick_failures(result);
    if (result.documents.length === 0) {
      return;
    }
    const accepted = filterByModelCapability(result.documents);
    if (accepted.length === 0) {
      return;
    }
    append_ready_documents(accepted);
  }

  async function handlePick(source: AttachmentSource): Promise<void> {
    if (is_picking_ref.current || is_extracting || attachments_blocked) {
      return;
    }
    is_picking_ref.current = true;
    setPicking(true);
    try {
      const result = await pick_documents(() => undefined, source);
      applyPickResult(result);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "选择文件失败", "error");
    } finally {
      is_picking_ref.current = false;
      setPicking(false);
    }
  }

  function removeAttachment(id: string): void {
    const target = attachments_ref.current.find((item) => item.id === id);
    if (target) {
      revoke_blob_url(target.previewUrl);
    }
    set_draft_attachments((previous) => previous.filter((item) => item.id !== id));
    editor_ref.current?.remove_mentions(id);
  }

  function mentionAttachment(draft_item: DraftAttachment): void {
    if (draft_item.status !== "ready") {
      return;
    }
    editor_ref.current?.insert_mention(draft_item.id, draft_item.name);
  }

  function previewAttachment(draft_item: DraftAttachment): void {
    if (draft_item.status !== "ready" || draft_item.kindHint !== "image") {
      pushToast("暂不支持预览该文件", "info");
      return;
    }
    const url = preview_url_of_draft(draft_item);
    if (!url) {
      pushToast("图片预览不可用，可能原文件已被移动或删除", "error");
      return;
    }
    setPreview({ name: draft_item.name, url });
  }

  /** 先占位、再解析：粘贴和拖拽都能立即看到卡片。 */
  function append_pending(seeds: PendingSeed[]): PendingItem[] {
    const previous = attachments_ref.current;
    const slots = MAX_ATTACHMENT_COUNT - previous.length;
    if (slots <= 0) {
      pushToast(`单条消息最多携带 ${MAX_ATTACHMENT_COUNT} 个附件`, "error");
      return [];
    }
    const accepted = seeds.slice(0, slots);
    if (seeds.length > slots) {
      pushToast(`单条消息最多携带 ${MAX_ATTACHMENT_COUNT} 个附件`, "error");
    }
    const names = previous.map((item) => item.name);
    const pending: PendingItem[] = accepted.map((seed) => {
      const name = unique_attachment_name(seed.desired_name, names);
      names.push(name);
      return {
        id: next_draft_id(),
        name,
        status: "pending",
        document: null,
        previewUrl: seed.preview_url,
        kindHint: seed.kind_hint,
        origin: seed.origin,
        seed,
      };
    });
    set_draft_attachments([...previous, ...pending]);
    return pending;
  }

  function promote_pending(id: string, document: UploadedDocument): void {
    const current = attachments_ref.current.find((item) => item.id === id);
    if (!current) {
      return;
    }
    const named = { ...document, name: current.name };
    // 浏览器图片带 data URL，桌面图片带受管 sourcePath；两者都没有时才保留本地 blob 兜底。
    const next_preview =
      named.kind === "image"
        ? named.previewUrl ?? (named.sourcePath ? null : current.previewUrl)
        : null;
    if (named.kind === "image") {
      remember_attachment_preview(named.name, next_preview);
    }
    if (is_blob_url(current.previewUrl) && current.previewUrl !== next_preview) {
      revoke_blob_url(current.previewUrl);
    }
    set_draft_attachments((previous) =>
      previous.map((item) =>
        item.id === id
          ? {
              ...item,
              status: "ready",
              document: named,
              name: named.name,
              previewUrl: next_preview,
              kindHint: named.kind === "image" ? "image" : "file",
            }
          : item,
      ),
    );
  }

  async function ingest_seeds(
    seeds: PendingSeed[],
    parse: (seed: PendingSeed, display_name: string) => Promise<DocumentPickResult>,
  ): Promise<void> {
    const pending = append_pending(seeds);
    await Promise.all(
      pending.map(async (item) => {
        try {
          const result = await parse(item.seed, item.name);
          report_pick_failures(result);
          const document = result.documents[0];
          if (!document) {
            removeAttachment(item.id);
            return;
          }
          const accepted = filterByModelCapability([document]);
          if (accepted.length === 0) {
            removeAttachment(item.id);
            return;
          }
          promote_pending(item.id, accepted[0]);
        } catch (error) {
          pushToast(error instanceof Error ? error.message : "解析文件失败", "error");
          removeAttachment(item.id);
        }
      }),
    );
  }

  function desired_paste_name(file: File, hint: "image" | "file"): string {
    const original = (file.name ?? "").trim();
    const is_generic_image =
      hint === "image" && (!original || /^(image|blob)(\.\w+)?$/i.test(original));
    if (is_generic_image) {
      paste_image_counter_ref.current += 1;
      const extension =
        read_extension(original) ||
        (file.type.split("/")[1] ?? "").replace("jpeg", "jpg") ||
        "png";
      return `粘贴的图片${paste_image_counter_ref.current}.${extension}`;
    }
    return original || (hint === "image" ? "粘贴的图片.png" : "粘贴的文件");
  }

  function file_seeds(files: File[], origin: "paste" | "drop"): PendingSeed[] {
    return files.map((file) => {
      const hint = kind_hint_from_file(file);
      return {
        desired_name:
          origin === "paste"
            ? desired_paste_name(file, hint)
            : file.name || (hint === "image" ? "图片.png" : "文件"),
        kind_hint: hint,
        preview_url: hint === "image" ? URL.createObjectURL(file) : null,
        origin,
        file,
      };
    });
  }

  function pasteFiles(files: File[]): boolean {
    if (files.length === 0) {
      return false;
    }
    if (is_generating_ref.current && !queue_enabled_ref.current) {
      pushToast("生成中无法添加附件", "info");
      return true;
    }
    const seeds = file_seeds(files, "paste");
    void ingest_seeds(seeds, (seed, display_name) => {
      if (!seed.file) {
        return Promise.resolve({ documents: [], failures: [] });
      }
      return read_clipboard_files([seed.file], [display_name]);
    });
    return true;
  }

  function dropBrowserFiles(files: File[]): void {
    if (files.length === 0) {
      return;
    }
    if (is_generating_ref.current && !queue_enabled_ref.current) {
      pushToast("生成中无法添加附件", "info");
      return;
    }
    const seeds = file_seeds(files, "drop");
    void ingest_seeds(seeds, (seed) =>
      read_browser_files(seed.file ? [seed.file] : []),
    );
  }

  function dropPaths(paths: string[]): void {
    if (paths.length === 0) {
      return;
    }
    if (is_generating_ref.current && !queue_enabled_ref.current) {
      pushToast("生成中无法添加附件", "info");
      return;
    }
    const seeds: PendingSeed[] = paths.map((path) => {
      const name = basename(path);
      return {
        desired_name: name,
        kind_hint: kind_hint_from_name(name),
        preview_url: null,
        origin: "drop",
        path,
      };
    });
    void ingest_seeds(seeds, (seed, display_name) => {
      if (!seed.path) {
        return Promise.resolve({ documents: [], failures: [] });
      }
      return extract_document_paths([seed.path], [display_name]);
    });
  }

  // 外部（快捷卡片 / 受控草稿）改写文字时，把纯文本同步回编辑区。
  useEffect(() => {
    if (draft === last_editor_text_ref.current) {
      return;
    }
    last_editor_text_ref.current = draft;
    editor_ref.current?.reset_plain_text(draft, false);
  }, [draft]);

  // 对话内「也加进日程 / 也记进长期记忆」快捷卡片：把预设提示词填进输入框。
  useEffect(() => {
    function handleCompose(event: Event): void {
      const text = (event as CustomEvent<string>).detail;
      if (typeof text !== "string" || !text.trim()) {
        return;
      }
      updateDraft(text);
      window.setTimeout(() => {
        editor_ref.current?.focus_end();
      }, 0);
    }
    window.addEventListener(COMPOSE_DRAFT_EVENT, handleCompose);
    return () => {
      window.removeEventListener(COMPOSE_DRAFT_EVENT, handleCompose);
    };
  });

  // 输入层高度（附件条 + 编辑区）变化时同步根容器目标高度，保证展开与增高动画跟手且不滞后。
  useLayoutEffect(() => {
    const element = editor_layer_ref.current;
    if (!element) {
      return;
    }
    const sync = (): void => {
      const measured = Math.max(STACKED_TEXTAREA_MIN_HEIGHT, Math.ceil(element.offsetHeight));
      setEditorLayerHeight((previous) => (previous === measured ? previous : measured));
    };
    sync();
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // 桌面端：整窗拖拽事件携带的是本地路径，交给 Rust 解析。
  useEffect(() => {
    if (!isTauriEnv()) {
      return;
    }
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/webview")
      .then(({ getCurrentWebview }) =>
        getCurrentWebview().onDragDropEvent((event) => {
          if (disposed) {
            return;
          }
          if (event.payload.type === "over" || event.payload.type === "enter") {
            setDragging(true);
            return;
          }
          if (event.payload.type === "drop") {
            setDragging(false);
            dropPaths(event.payload.paths);
            return;
          }
          setDragging(false);
        }),
      )
      .then((stop) => {
        if (disposed) {
          stop();
          return;
        }
        unlisten = stop;
      })
      .catch(() => {
        // 拖拽事件不可用时仍可用加号选择文件与粘贴。
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [pushToast]);

  // 浏览器预览：DOM 拖拽读取 File 对象。
  useEffect(() => {
    if (isTauriEnv()) {
      return;
    }
    function handleDragOver(event: DragEvent): void {
      if (!event.dataTransfer?.types.includes("Files")) {
        return;
      }
      event.preventDefault();
      setDragging(true);
    }
    function handleDragLeave(event: DragEvent): void {
      if (event.relatedTarget === null) {
        setDragging(false);
      }
    }
    function handleDrop(event: DragEvent): void {
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length === 0) {
        return;
      }
      event.preventDefault();
      setDragging(false);
      dropBrowserFiles(files);
    }
    window.addEventListener("dragover", handleDragOver);
    window.addEventListener("dragleave", handleDragLeave);
    window.addEventListener("drop", handleDrop);
    return () => {
      window.removeEventListener("dragover", handleDragOver);
      window.removeEventListener("dragleave", handleDragLeave);
      window.removeEventListener("drop", handleDrop);
    };
  }, [pushToast]);

  // 页面内 Ctrl+V：焦点不在任何输入控件/弹窗里时也接管文件，直接加入当前输入框。
  // 编辑区自身、模型搜索框、弹窗输入框的粘贴不受影响。
  useEffect(() => {
    function handleWindowPaste(event: ClipboardEvent): void {
      if (event.defaultPrevented) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target?.closest(
          "input, textarea, [contenteditable='true'], [role='dialog'], [role='textbox']",
        )
      ) {
        return;
      }
      const data = event.clipboardData;
      if (!data) {
        return;
      }
      const files: File[] = [];
      for (const item of Array.from(data.items ?? [])) {
        if (item.kind === "file") {
          const file = item.getAsFile();
          if (file) {
            files.push(file);
          }
        }
      }
      if (files.length === 0) {
        for (const file of Array.from(data.files ?? [])) {
          files.push(file);
        }
      }
      if (files.length === 0) {
        return;
      }
      event.preventDefault();
      pasteFiles(files);
    }
    window.addEventListener("paste", handleWindowPaste);
    return () => window.removeEventListener("paste", handleWindowPaste);
  }, []);

  useEffect(() => {
    const clearPressing = (): void => {
      is_pressing_model_ref.current = false;
    };
    window.addEventListener("pointerup", clearPressing);
    window.addEventListener("pointercancel", clearPressing);
    return () => {
      window.removeEventListener("pointerup", clearPressing);
      window.removeEventListener("pointercancel", clearPressing);
    };
  }, []);

  useEffect(
    () => () => {
      for (const item of attachments_ref.current) {
        revoke_blob_url(item.previewUrl);
      }
    },
    [],
  );

  function handleComposerFocusCapture(event: FocusEvent<HTMLDivElement>): void {
    const target = event.target as Node | null;
    if (
      (target !== null && editor_layer_ref.current?.contains(target)) ||
      (target !== null && model_slot_ref.current?.contains(target))
    ) {
      setInputFocused(true);
    }
  }

  function handleComposerBlurCapture(event: FocusEvent<HTMLDivElement>): void {
    if (is_pressing_model_ref.current) {
      return;
    }
    const next = event.relatedTarget as Node | null;
    if (
      !(next !== null && editor_layer_ref.current?.contains(next)) &&
      !(next !== null && model_slot_ref.current?.contains(next))
    ) {
      setInputFocused(false);
    }
  }

  function handleModelMenuOpenChange(next_open: boolean): void {
    setModelMenuOpen(next_open);
    if (!next_open) {
      const active = document.activeElement;
      const stays_inside =
        active !== null &&
        (Boolean(editor_layer_ref.current?.contains(active)) ||
          Boolean(model_slot_ref.current?.contains(active)));
      if (!stays_inside) {
        setInputFocused(false);
      }
    }
  }

  /** 在清空草稿前量出编辑区文字与胶囊内附件卡片的起点，供飞行层从原位起飞。 */
  function capture_flight_source(): MessageFlightSource {
    const layer = editor_layer_ref.current;
    const editable = layer?.querySelector<HTMLElement>(".composer-editor") ?? null;
    const capsule = capsule_ref.current;
    let text: FlightPoint | null = null;
    if (editable) {
      const rect = editable.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        text = {
          x: rect.left + TEXTAREA_PAD_X - BUBBLE_PAD_X,
          y: rect.top + TEXTAREA_PAD_Y - BUBBLE_PAD_Y,
        };
      }
    }
    if (!text && capsule) {
      const rect = capsule.getBoundingClientRect();
      text = { x: rect.left + BUBBLE_PAD_X, y: rect.top + BUBBLE_PAD_Y };
    }
    const attachment_points: FlightPoint[] = [];
    if (layer) {
      layer.querySelectorAll<HTMLElement>("[data-composer-attachment]").forEach((tile) => {
        const rect = tile.getBoundingClientRect();
        attachment_points.push({ x: rect.left, y: rect.top });
      });
    }
    return { text, attachments: attachment_points };
  }

  function to_payload(draft_item: DraftAttachment & { document: UploadedDocument }): ConversationAttachment {
    const { name, text, sourcePath, kind, mimeType, images } = draft_item.document;
    return {
      name,
      text,
      sourcePath: sourcePath ?? null,
      kind,
      mimeType: mimeType ?? null,
      images: images ?? [],
    };
  }

  async function handleSend(): Promise<void> {
    if (!can_send) {
      return;
    }
    const editor_document =
      editor_ref.current?.get_document() ?? empty_editor_document();
    const content = editor_document.text.trim();
    if (!content && ready_drafts.length === 0) {
      return;
    }
    const submitted = ready_drafts;
    const payload = submitted.map(to_payload);
    if (is_queue_mode && on_queue_send) {
      // 入队会立即触发队列渲染与平滑滚动：先量好飞行起点、同步入队拿到 item id，再清空草稿并启动 pending 飞行。
      // 队列分支是同步入队，不能受上一轮 sendMessage Promise 尚未返回（is_submitting_ref）阻塞。
      const source = capture_flight_source();
      const queue_item_id = on_queue_send(content, payload);
      if (!queue_item_id) {
        return;
      }
      last_editor_text_ref.current = "";
      updateDraft("");
      editor_ref.current?.reset_document(empty_editor_document(), false);
      set_draft_attachments([]);
      editor_ref.current?.focus_end();
      if (!needs_model_config) {
        start_message_flight({
          conversation_id,
          content,
          attachments: payload.map((attachment, index) => ({
            name: attachment.name,
            kind: flight_attachment_kind(attachment),
            image_count: attachment.images?.length ?? 0,
            preview_url: preview_url_of_draft(submitted[index]),
          })),
          source,
          baseline_ids: [],
          variant: "pending",
          target_pending_id: queue_item_id,
        });
      } else {
        cancel_message_flight();
      }
      return;
    }
    if (is_submitting_ref.current) {
      return;
    }
    const flight_id = needs_model_config
      ? null
      : start_message_flight({
          conversation_id,
          content,
          attachments: payload.map((attachment, index) => ({
            name: attachment.name,
            kind: flight_attachment_kind(attachment),
            image_count: attachment.images?.length ?? 0,
            preview_url: preview_url_of_draft(submitted[index]),
          })),
          source: capture_flight_source(),
          baseline_ids: useChatStore
            .getState()
            .nodes.filter((node) => node.role === "user")
            .map((node) => node.id),
        });
    // 先清空避免重复提交；失败时回填编辑区（含提及 token）与附件。
    is_submitting_ref.current = true;
    last_editor_text_ref.current = "";
    updateDraft("");
    editor_ref.current?.reset_document(empty_editor_document(), false);
    set_draft_attachments([]);
    let succeeded = false;
    try {
      succeeded = await on_send(content, payload);
    } catch {
      succeeded = false;
    } finally {
      is_submitting_ref.current = false;
    }
    if (!succeeded) {
      if (flight_id) {
        cancel_message_flight(flight_id);
      }
      last_editor_text_ref.current = content;
      updateDraft(content);
      editor_ref.current?.reset_document(editor_document, false);
      set_draft_attachments((previous) => [...submitted, ...previous]);
      window.setTimeout(() => editor_ref.current?.focus_end(), 0);
    }
  }

  return (
    <div
      className="relative flex w-full flex-col gap-1.5 transition-[height] ease-[var(--ease-in-out)] motion-reduce:transition-none"
      style={{
        height: composer_height,
        transitionDuration: `${COMPOSER_HEIGHT_TRANSITION_MS}ms`,
      }}
    >
      {is_dragging ? (
        <div className="pointer-events-none fixed inset-3 z-50 flex items-center justify-center rounded-panel border-2 border-dashed border-accent bg-surface/90 text-fg fade-rise">
          <span className="text-[14px] font-medium">松开以添加文件</span>
        </div>
      ) : null}

      <LiquidGlassSurface
        asChild
        variant="capsule"
        requireRefractionInLight={false}
        tintMode="subtle"
        tintAlpha={0.44}
      >
        <div
          ref={capsule_ref}
          onFocusCapture={handleComposerFocusCapture}
          onBlurCapture={handleComposerBlurCapture}
          className={cn(
            "relative h-full rounded-[28px] px-2 py-1.5",
            is_stacked
              ? "grid grid-cols-[auto_minmax(0,1fr)_auto] grid-rows-[minmax(0,1fr)_auto] items-center gap-x-1.5 overflow-clip"
              : "flex items-end gap-1.5",
            "transition-shadow duration-[var(--duration-quick)] ease-[var(--ease-out)] focus-within:shadow-[0_6px_28px_-8px_rgba(16,24,40,0.16)]",
          )}
        >
          <button
            type="button"
            aria-label="添加附件"
            title={
              attachments_blocked
                ? "正在解析附件或生成中无法添加附件"
                : is_picking
                  ? "正在打开文件选择…"
                  : is_generating
                    ? "添加附件到待发送消息"
                    : "添加附件"
            }
            disabled={attachments_blocked}
            onPointerDown={plus_light.on_pointer_down}
            onClick={(event) => {
              if (event.detail === 0) {
                plus_light.pulse_from_keyboard_click(event.currentTarget);
              }
              setSheetOpen(true);
            }}
            className={cn(
              "relative inline-flex size-11 shrink-0 items-center justify-center rounded-full bg-[var(--color-tab-pill-bg)] text-fg",
              "transition-colors hover:bg-fg/10 active:bg-fg/15",
              is_stacked ? "col-start-1 row-start-2 z-20" : "z-10",
              attachments_blocked && "cursor-not-allowed opacity-50",
            )}
          >
            {is_extracting || is_picking ? (
              <Loader2 size={17} className="animate-spin" />
            ) : (
              <Plus size={19} />
            )}
          </button>

          <div
            ref={model_slot_ref}
            inert={is_stacked && !is_composer_expanded}
            aria-hidden={is_stacked ? !is_composer_expanded : undefined}
            onPointerDownCapture={() => {
              is_pressing_model_ref.current = true;
            }}
            onClickCapture={() => {
              is_pressing_model_ref.current = false;
            }}
            className={cn(
              "relative flex items-center",
              is_stacked
                ? "col-start-2 row-start-2 z-20 w-full min-w-0 overflow-hidden motion-reduce:transition-none"
                : "z-10 min-w-0 max-w-[260px] shrink-0",
            )}
            style={
              is_stacked
                ? {
                    opacity: is_composer_expanded ? 1 : 0,
                    transform: is_composer_expanded
                      ? "translate3d(0, 0, 0) scale(1)"
                      : "translate3d(0, 6px, 0) scale(0.97)",
                    pointerEvents: is_composer_expanded ? "auto" : "none",
                    transition: is_composer_expanded
                      ? "opacity var(--duration-quick) var(--ease-out) 40ms, transform var(--duration-quick) var(--ease-out) 40ms"
                      : "opacity var(--duration-instant) var(--ease-out), transform var(--duration-instant) var(--ease-out)",
                  }
                : undefined
            }
          >
            <ModelSelector
              configs={configs}
              selection={selection}
              on_selection_change={on_selection_change}
              on_manage_configs={on_manage_configs}
              on_open_change={handleModelMenuOpenChange}
              compact
              is_expanded
              className="w-full"
            />
          </div>

          {/* 编辑层：附件条与富文本都在胶囊内部，随展开态一起上移；位移与高度过渡同拍，避免文字先到位、胶囊还在变高。 */}
          <div
            ref={editor_layer_ref}
            style={{
              ...(is_stacked
                ? {
                    transform: is_composer_expanded
                      ? `translate3d(0, ${EXPANDED_TEXTAREA_OFFSET_Y}px, 0)`
                      : `translate3d(${COLLAPSED_TEXTAREA_OFFSET_X}px, 0, 0)`,
                    clipPath: is_composer_expanded
                      ? "inset(0 0 0 0)"
                      : `inset(0 ${COLLAPSED_TEXTAREA_CLIP_RIGHT}px 0 0)`,
                  }
                : {}),
              transitionDuration: `${COMPOSER_HEIGHT_TRANSITION_MS}ms`,
            }}
            className={cn(
              "absolute bottom-1.5 left-3 right-3 z-10 flex min-h-[44px] flex-col gap-1.5",
              "transition-[transform,clip-path] ease-[var(--ease-in-out)] motion-reduce:transition-none",
            )}
          >
            {ordered_attachments.length > 0 ? (
              <div
                className={cn(
                  "flex items-start gap-2 overflow-x-auto px-1 pb-0.5",
                  "[scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
                )}
              >
                {ordered_attachments.map((item, index) => (
                  <ComposerAttachmentCard
                    key={item.id}
                    attachment={tile_attachment_of(item)}
                    pending={item.status === "pending"}
                    tooltip_align={
                      index === 0
                        ? "start"
                        : index === ordered_attachments.length - 1
                          ? "end"
                          : "center"
                    }
                    on_remove={() => removeAttachment(item.id)}
                    on_mention={() => mentionAttachment(item)}
                    on_preview={() => previewAttachment(item)}
                  />
                ))}
              </div>
            ) : null}

            <ComposerEditor
              ref={editor_ref}
              placeholder={
                active_flight
                  ? ""
                  : is_queue_mode
                    ? "添加后续消息…"
                    : "发送消息…"
              }
              aria_label="消息内容"
              on_change={handleEditorChange}
              on_send={() => void handleSend()}
              on_paste_files={pasteFiles}
            />
          </div>

          {is_queue_mode && !needs_model_config ? (
            <>
              <div
                aria-hidden="true"
                data-queue-hint=""
                className={cn(
                  "pointer-events-none hidden items-center gap-2 whitespace-nowrap select-none min-[460px]:flex",
                  "transition-[opacity,transform] duration-[180ms] ease-[var(--ease-out)] motion-reduce:transition-none",
                  is_stacked ? "absolute right-[60px] bottom-1.5 z-20 h-11" : "mr-2",
                )}
                style={{
                  opacity: can_queue ? 1 : 0,
                  transform: can_queue
                    ? "translate3d(0, 0, 0)"
                    : "translate3d(4px, 0, 0)",
                }}
              >
                <span className="text-[12px] text-muted">加入队列</span>
                <kbd className="rounded-md bg-[var(--color-hover)] px-1.5 py-1 font-sans text-[11px] leading-none text-fg-soft">
                  Ctrl ↵
                </kbd>
              </div>
              <div
                className={cn(
                  "relative size-11 shrink-0",
                  is_stacked ? "col-start-3 row-start-2 z-20" : "z-10",
                )}
              >
                <button
                  type="button"
                  aria-label="停止生成"
                  title="停止生成并清空待发送队列，已生成内容会保留"
                  aria-hidden={can_queue}
                  tabIndex={can_queue ? -1 : 0}
                  onClick={on_stop}
                  style={{
                    opacity: can_queue ? 0 : 1,
                    transform: can_queue ? "scale(0.86)" : "scale(1)",
                    pointerEvents: can_queue ? "none" : "auto",
                  }}
                  className="absolute inset-0 inline-flex items-center justify-center rounded-full bg-white/75 text-fg shadow-[inset_0_0_0_0.5px_rgba(27,29,34,0.10)] transition-[opacity,transform,background-color] duration-[160ms] ease-[var(--ease-out)] hover:bg-white/90 motion-reduce:transition-none"
                >
                  <Square size={13} fill="currentColor" />
                </button>
                <button
                  type="button"
                  aria-label="加入队列"
                  title={
                    can_queue
                      ? "加入队列（Enter 或 Ctrl+Enter），本轮 step 结束后插入"
                      : "请输入消息或添加附件后再加入队列"
                  }
                  disabled={!can_queue}
                  aria-hidden={!can_queue}
                  tabIndex={can_queue ? 0 : -1}
                  onPointerDown={send_light.on_pointer_down}
                  onClick={(event) => {
                    if (event.detail === 0) {
                      send_light.pulse_from_keyboard_click(event.currentTarget);
                    }
                    void handleSend();
                  }}
                  style={{
                    opacity: can_queue ? 1 : 0,
                    transform: can_queue ? "scale(1)" : "scale(0.86)",
                    pointerEvents: can_queue ? "auto" : "none",
                  }}
                  className={cn(
                    "absolute inset-0 inline-flex items-center justify-center rounded-full",
                    "transition-[opacity,transform] duration-[160ms] ease-[var(--ease-out)] motion-reduce:transition-none",
                    can_queue
                      ? "bg-bubble-user text-bubble-user-fg shadow-[0_1px_3px_rgba(16,24,40,0.22),0_0_0_0.5px_rgba(255,255,255,0.28)]"
                      : "bg-[var(--color-tab-pill-bg)] text-fg/45",
                  )}
                >
                  <ArrowUp size={17} strokeWidth={2.2} />
                </button>
              </div>
            </>
          ) : is_generating ? (
            <button
              type="button"
              aria-label="停止生成"
              title="停止生成，已生成内容会保留"
              onClick={on_stop}
              className={cn(
                "relative inline-flex size-11 shrink-0 items-center justify-center rounded-full bg-white/75 text-fg shadow-[inset_0_0_0_0.5px_rgba(27,29,34,0.10)] transition-colors hover:bg-white/90",
                is_stacked ? "col-start-3 row-start-2 z-20" : "z-10",
              )}
            >
              <Square size={13} fill="currentColor" />
            </button>
          ) : needs_model_config ? (
            <button
              type="button"
              title="尚未配置模型，点击前往设置"
              onClick={on_manage_configs}
              className={cn(
                "relative inline-flex h-11 shrink-0 items-center gap-1 rounded-pill bg-white/75 px-3 text-[12.5px] font-medium text-fg shadow-[inset_0_0_0_0.5px_rgba(27,29,34,0.10)] transition-colors hover:bg-white/90",
                is_stacked ? "col-start-3 row-start-2 z-20" : "z-10",
              )}
            >
              去配置模型
            </button>
          ) : (
            <button
              type="button"
              aria-label="发送"
              title={can_send ? "发送" : "请输入消息或添加附件后再发送"}
              disabled={!can_send}
              onPointerDown={send_light.on_pointer_down}
              onClick={(event) => {
                if (event.detail === 0) {
                  send_light.pulse_from_keyboard_click(event.currentTarget);
                }
                void handleSend();
              }}
              className={cn(
                "relative inline-flex size-11 shrink-0 items-center justify-center rounded-full transition-[background-color,color,box-shadow,transform] duration-[var(--duration-instant)]",
                "fine:active:scale-[0.94] motion-reduce:transition-none",
                is_stacked ? "col-start-3 row-start-2 z-20" : "z-10",
                can_send
                  ? "bg-bubble-user text-bubble-user-fg shadow-[0_1px_3px_rgba(16,24,40,0.22),0_0_0_0.5px_rgba(255,255,255,0.28)]"
                  : "cursor-not-allowed bg-[var(--color-tab-pill-bg)] text-fg/45",
              )}
            >
              <ArrowUp size={17} strokeWidth={2.2} />
            </button>
          )}
        </div>
      </LiquidGlassSurface>

      <AttachmentSheet
        open={is_sheet_open}
        on_open_change={setSheetOpen}
        on_pick={(source) => void handlePick(source)}
        disabled={attachments_blocked}
      />

      <AttachmentFullscreenPreview preview={preview} on_close={() => setPreview(null)} />
    </div>
  );
}
