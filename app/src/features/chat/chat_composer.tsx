import { useEffect, useLayoutEffect, useRef, useState, type FocusEvent } from "react";
import {
  ArrowUp,
  FileText,
  History,
  Lightbulb,
  ListTodo,
  Loader2,
  PenLine,
  Plus,
  Square,
  X,
} from "lucide-react";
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
  type AttachmentSource,
} from "@/api/document_api";
import { cn } from "@/shared/lib/cn";
import { useAppStore } from "@/stores/app_store";
import { LiquidGlassSurface } from "@/ui/primitives/liquid_glass";
import { AttachmentSheet } from "./attachment_sheet";
import { ModelSelector, type ChatModelSelection } from "./model_selector";
import { COMPOSE_DRAFT_EVENT } from "./saved_items_card";

const MAX_ATTACHMENT_COUNT = 10;
/** 窄屏文本域单行基准高度（px），与 `size-11`（44px）按钮严格等高居中。 */
const STACKED_TEXTAREA_MIN_HEIGHT = 44;
/** 窄屏文本域最大高度（px），与 `max-h-48`（192px）一致。 */
const TEXTAREA_MAX_HEIGHT = 192;
/** 窄屏底栏与上方文本域的垂直间距（px）。 */
const STACKED_ROW_GAP = 2;
/**
 * 窄屏收起态时文本域的水平平移（px）：
 * 容器左内距 8 + 「＋」44 + 间距 6 = 58，减去文本域自身 left: 12 与 px-1(4) = 16，得 42。
 */
const COLLAPSED_TEXTAREA_OFFSET_X = 42;
/**
 * 窄屏收起态时文本域右侧裁剪量（px）：
 * 收起态文本域向右平移 42px 后右边界比容器多出 30px，
 * 裁掉 88px 恰好停在右侧发送钮（8 + 44 + 6 = 58px）左侧。
 */
const COLLAPSED_TEXTAREA_CLIP_RIGHT = 88;
/** 窄屏展开态文本域上移量（px）：底栏高度 44 + 行间距 2 = 46。 */
const EXPANDED_TEXTAREA_OFFSET_Y = -(STACKED_TEXTAREA_MIN_HEIGHT + STACKED_ROW_GAP);

interface ComposerSuggestion {
  label: string;
  prompt: string;
  icon: typeof PenLine;
}

const SUGGESTIONS: ComposerSuggestion[] = [
  { label: "记一件事", prompt: "帮我记一下：", icon: PenLine },
  { label: "整理今天的待办", prompt: "帮我整理今天要做的事：", icon: ListTodo },
  { label: "回顾上周", prompt: "回顾一下上周发生过什么", icon: History },
  { label: "给我一些思路", prompt: "关于这件事给我一些思路：", icon: Lightbulb },
];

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
  show_suggestions?: boolean;
  /** 受控草稿；不传时使用组件内部状态。 */
  draft_text?: string;
  on_draft_change?: (text: string) => void;
}

/**
 * 对话输入条：液态玻璃大圆角胶囊。
 *
 * - 窄屏：未聚焦且无内容时收起为单行 `[＋][输入引导][发送]`；
 *   聚焦后平滑展开为两行（文本域移至上方，下方显露模型切换器），
 *   有文字或附件时失焦也保持展开态。
 * - 桌面端：维持单行 `[＋][模型选择器][文本域][发送]`。
 */
export function ChatComposer({
  is_generating,
  on_send,
  on_stop,
  configs,
  selection,
  on_selection_change,
  on_manage_configs,
  show_suggestions = false,
  draft_text,
  on_draft_change,
}: ChatComposerProps) {
  const [inner_draft, setInnerDraft] = useState("");
  const [attachments, setAttachments] = useState<UploadedDocument[]>([]);
  const [is_extracting, setExtracting] = useState(false);
  /** 系统文件对话框已弹出、尚未返回；与解析态分开，用于即时反馈。 */
  const [is_picking, setPicking] = useState(false);
  const [is_dragging, setDragging] = useState(false);
  const [is_sheet_open, setSheetOpen] = useState(false);
  const [is_input_focused, setInputFocused] = useState(false);
  const [is_model_menu_open, setModelMenuOpen] = useState(false);
  const [textarea_height, setTextareaHeight] = useState(STACKED_TEXTAREA_MIN_HEIGHT);
  const textarea_ref = useRef<HTMLTextAreaElement | null>(null);
  const model_slot_ref = useRef<HTMLDivElement | null>(null);
  /**
   * 触控 Safari 点按按钮时按钮不一定拿焦点，textarea 会先触发 blur(relatedTarget=null)。
   * 记录指针是否正按在模型选择器上，避免点开菜单前闪一下收起。
   */
  const is_pressing_model_ref = useRef(false);
  /** 系统文件对话框是否已打开；用于拦住重复触发。 */
  const is_picking_ref = useRef(false);
  const pushToast = useAppStore((state) => state.pushToast);
  /**
   * 桌面与移动端统一采用单行胶囊 ↔ 两行输入态切换：
   * 未聚焦且无文字/附件时为单行 `[＋][placeholder][发送]`，隐藏模型选择器减少视觉负担；
   * 聚焦、模型面板打开，或输入框存在文字/附件时平滑展开为两行并显露模型选择器。
   * DOM 不拆分重挂载，textarea 全程保留焦点与原生光标，只用 transform 平滑位移。
   */
  const is_stacked = true;
  const is_controlled = draft_text !== undefined;
  const draft = is_controlled ? draft_text : inner_draft;
  const trimmed = draft.trim();
  const has_content = draft.length > 0 || attachments.length > 0;
  const is_composer_expanded =
    is_input_focused || is_model_menu_open || has_content;
  // 没有任何模型配置时，发送必然失败（后端返回 notConfigured）。
  // 与其让用户点了才知道，不如把按钮换成「去配置模型」。
  const has_model_config = configs.length > 0;
  const needs_model_config =
    !has_model_config && (Boolean(trimmed) || attachments.length > 0);
  const can_send =
    (Boolean(trimmed) || attachments.length > 0) && !is_generating && !is_extracting;

  function updateDraft(next: string): void {
    if (is_controlled) {
      on_draft_change?.(next);
      return;
    }
    setInnerDraft(next);
  }

  function applyPickResult(result: DocumentPickResult): void {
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
    if (result.documents.length === 0) {
      return;
    }
    const accepted = filterByModelCapability(result.documents);
    if (accepted.length === 0) {
      return;
    }
    setAttachments((previous) => {
      const next = [...previous, ...accepted];
      if (next.length > MAX_ATTACHMENT_COUNT) {
        pushToast(`单条消息最多携带 ${MAX_ATTACHMENT_COUNT} 个附件`, "error");
        return next.slice(0, MAX_ATTACHMENT_COUNT);
      }
      return next;
    });
  }

  /**
   * 按当前选中模型声明的输入类型过滤附件。
   *
   * 模型未声明任何输入类型时按「只支持文本」处理（与后端一致）；
   * 被拦下的附件逐个提示，返回可以加入列表的部分。
   */
  function filterByModelCapability(documents: UploadedDocument[]): UploadedDocument[] {
    const config = configs.find((item) => item.id === selection.config_id) ?? configs[0];
    const model = selection.model ?? config?.models?.[0] ?? config?.model ?? null;
    if (!config || !model) {
      return documents;
    }
    const input_types = config.modelSettings?.[model]?.inputTypes ?? (["text"] as const);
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
        // 文档内嵌图片不拦整份文档：不支持图片时后端会把图片降级为文本说明，
        // 用户选的是一份文档，不该因为文档里带图就发不出去。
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

  async function handlePick(source: AttachmentSource): Promise<void> {
    // 生成中不打开文件选择：本轮回复尚未结束，新附件无法发送。
    // picking 期间按钮仍可点，用 ref 拦住重复弹框。
    if (is_picking_ref.current || is_extracting || is_generating) {
      return;
    }
    is_picking_ref.current = true;
    // 立即反馈，原生对话框创建期间不再毫无响应。
    setPicking(true);
    try {
      // 只有真正选到文件、开始解析时才进入解析态；取消选择保持可输入可发送。
      const result = await pick_documents(() => setExtracting(true), source);
      applyPickResult(result);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "选择文件失败", "error");
    } finally {
      is_picking_ref.current = false;
      setPicking(false);
      setExtracting(false);
    }
  }

  function removeAttachment(index: number): void {
    setAttachments((previous) => previous.filter((_, item_index) => item_index !== index));
  }

  // 对话内「也加进日程 / 也记进长期记忆」快捷卡片：把预设提示词填进输入框。
  useEffect(() => {
    function handleCompose(event: Event): void {
      const text = (event as CustomEvent<string>).detail;
      if (typeof text !== "string" || !text.trim()) {
        return;
      }
      updateDraft(text);
      // 等待 React 写回受控值后聚焦，光标落到末尾便于继续补充。
      window.setTimeout(() => {
        const element = textarea_ref.current;
        if (element) {
          element.focus();
          element.setSelectionRange(element.value.length, element.value.length);
        }
      }, 0);
    }
    window.addEventListener(COMPOSE_DRAFT_EVENT, handleCompose);
    return () => {
      window.removeEventListener(COMPOSE_DRAFT_EVENT, handleCompose);
    };
  });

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
            const paths = event.payload.paths;
            if (paths.length === 0) {
              return;
            }
            setExtracting(true);
            void extract_document_paths(paths)
              .then(applyPickResult)
              .catch((error: unknown) => {
                pushToast(error instanceof Error ? error.message : "解析文件失败", "error");
              })
              .finally(() => setExtracting(false));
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
        // 拖拽事件不可用时仍可用加号选择文件。
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [pushToast]);

  // 浏览器预览：DOM 拖拽只有文本文件可读。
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
      setExtracting(true);
      void read_browser_files(files)
        .then(applyPickResult)
        .catch((error: unknown) => {
          pushToast(error instanceof Error ? error.message : "读取文件失败", "error");
        })
        .finally(() => setExtracting(false));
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

  useLayoutEffect(() => {
    const element = textarea_ref.current;
    if (!element) {
      return;
    }
    element.style.height = "auto";
    const measured = is_stacked
      ? Math.max(STACKED_TEXTAREA_MIN_HEIGHT, Math.min(element.scrollHeight, TEXTAREA_MAX_HEIGHT))
      : Math.min(element.scrollHeight, TEXTAREA_MAX_HEIGHT);
    element.style.height = `${measured}px`;
    setTextareaHeight((previous) => (previous === measured ? previous : measured));
  }, [draft, is_stacked]);

  function handleComposerFocusCapture(event: FocusEvent<HTMLDivElement>): void {
    const target = event.target as Node | null;
    if (
      target === textarea_ref.current ||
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
      next !== textarea_ref.current &&
      !(next !== null && model_slot_ref.current?.contains(next))
    ) {
      setInputFocused(false);
    }
  }

  function handleModelMenuOpenChange(next_open: boolean): void {
    setModelMenuOpen(next_open);
    if (!next_open) {
      // 菜单收起后以真实焦点为准：触控 Safari 下触发钮未必获焦，避免残留展开态。
      const active = document.activeElement;
      const stays_inside =
        active !== null &&
        (active === textarea_ref.current || Boolean(model_slot_ref.current?.contains(active)));
      if (!stays_inside) {
        setInputFocused(false);
      }
    }
  }

  async function handleSend(): Promise<void> {
    if (!can_send) {
      return;
    }
    const content = trimmed;
    const submitted = attachments;
    // kind/mimeType 必须一起带上：后端按 kind 区分文本与多模态媒体，
    // 只传 name/text 会让图片退化成空文本附件。
    // images 是文档内嵌图片的落盘元信息，不带则后端收不到图片归属。
    const payload = submitted.map(
      ({ name, text, sourcePath, kind, mimeType, images }) => ({
        name,
        text,
        sourcePath: sourcePath ?? null,
        kind: kind ?? "text",
        mimeType: mimeType ?? null,
        images: images ?? [],
      }),
    );
    // 先清空避免重复提交；失败时回填，草稿是空会话场景下的唯一副本。
    updateDraft("");
    setAttachments([]);
    let succeeded = false;
    try {
      succeeded = await on_send(content, payload);
    } catch {
      succeeded = false;
    }
    if (!succeeded) {
      updateDraft(content);
      setAttachments((previous) => [...submitted, ...previous]);
    }
  }

  function applySuggestion(prompt: string): void {
    updateDraft(prompt);
    textarea_ref.current?.focus();
  }

  return (
    <div className="relative flex w-full flex-col gap-1.5">
      {is_dragging ? (
        <div className="pointer-events-none fixed inset-3 z-50 flex items-center justify-center rounded-panel border-2 border-dashed border-accent bg-surface/90 text-fg fade-rise">
          <span className="text-[14px] font-medium">松开以添加文件</span>
        </div>
      ) : null}

      {/*
       * 附件 chip 只在这里出现。模型选择器已经移进胶囊（见下），
       * 所以这一行没有 chip、也不在解析时完全不渲染，不留空行。
       */}
      {attachments.length > 0 || is_extracting ? (
        <div className="flex flex-wrap items-center gap-1.5 px-1">
          {attachments.map((attachment, index) => (
            <span
              key={`${attachment.name}-${index}`}
              className="inline-flex max-w-[200px] items-center gap-1.5 rounded-pill bg-surface/80 px-2 py-1 text-[11.5px] text-fg-soft"
            >
              <FileText size={12} className="shrink-0" />
              <span className="truncate">{attachment.name}</span>
              {attachment.images?.length ? (
                // 图片数与页码是用户判断「这份文档带图」的唯一线索，必须显式标出。
                <span className="shrink-0 rounded-pill bg-hover px-1.5 text-[10.5px] text-muted">
                  图片 × {attachment.images.length}
                </span>
              ) : null}
              <button
                type="button"
                aria-label={`移除附件 ${attachment.name}`}
                className="shrink-0 rounded-full text-muted hover:text-fg"
                onClick={() => removeAttachment(index)}
              >
                <X size={12} />
              </button>
            </span>
          ))}
          {is_extracting ? (
            <span className="inline-flex items-center gap-1.5 px-1 py-1 text-[11.5px] text-muted">
              <Loader2 size={12} className="animate-spin" />
              正在解析文件…
            </span>
          ) : null}
        </div>
      ) : null}

      <div
        onFocusCapture={handleComposerFocusCapture}
        onBlurCapture={handleComposerBlurCapture}
        className={cn(
          "relative rounded-[28px] px-2 py-1.5",
          // 窄屏（is_stacked）：三列两行网格——第一行是 0fr↔1fr 展开占位，
          // 第二行常驻 `[＋][模型选择器][发送]`；textarea 保持为同一个 DOM 节点，
          // 绝对定位并用 transform + clip-path 在单行中央与上方整行之间平滑位移，
          // overflow-clip 裁掉收起态向右平移溢出的透明盒，同时保留外阴影。
          // 宽屏：维持单行 flex。
          is_stacked
            ? "grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-1.5 overflow-clip"
            : "flex items-end gap-1.5",
          "transition-shadow duration-[var(--duration-quick)] ease-[var(--ease-out)] focus-within:shadow-[0_6px_28px_-8px_rgba(16,24,40,0.16)]",
        )}
      >
        <LiquidGlassSurface
          asBackground
          variant="capsule"
          requireRefractionInLight={false}
          tintMode="subtle"
          tintAlpha={0.44}
        />

        {is_stacked ? (
          /* 展开占位层：只动画 grid-template-rows，打字换行时高度即时跟随不滞后。 */
          <div
            aria-hidden="true"
            className="col-span-3 row-start-1 grid transition-[grid-template-rows] duration-[var(--duration-smooth)] ease-[var(--ease-out)] motion-reduce:transition-none"
            style={{ gridTemplateRows: is_composer_expanded ? "1fr" : "0fr" }}
          >
            <div className="min-h-0 overflow-hidden">
              <div style={{ height: `${textarea_height + STACKED_ROW_GAP}px` }} />
            </div>
          </div>
        ) : null}

        <button
          type="button"
          aria-label="添加附件"
          title={
            is_generating
              ? "生成中无法添加附件"
              : is_picking
                ? "正在打开文件选择…"
                : "添加附件"
          }
          disabled={is_extracting || is_generating}
          onClick={() => setSheetOpen(true)}
          className={cn(
            "relative inline-flex size-11 shrink-0 items-center justify-center rounded-full bg-[var(--color-tab-pill-bg)] text-fg",
            "transition-colors hover:bg-fg/10 active:bg-fg/15",
            is_stacked ? "col-start-1 row-start-2 z-20" : "z-10",
            (is_extracting || is_generating) && "cursor-not-allowed opacity-50",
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

        <textarea
          ref={textarea_ref}
          value={draft}
          rows={1}
          aria-label="消息内容"
          placeholder="发送消息…"
          style={
            is_stacked
              ? {
                  transform: is_composer_expanded
                    ? `translate3d(0, ${EXPANDED_TEXTAREA_OFFSET_Y}px, 0)`
                    : `translate3d(${COLLAPSED_TEXTAREA_OFFSET_X}px, 0, 0)`,
                  clipPath: is_composer_expanded
                    ? "inset(0 0 0 0)"
                    : `inset(0 ${COLLAPSED_TEXTAREA_CLIP_RIGHT}px 0 0)`,
                }
              : undefined
          }
          className={cn(
            "z-10 block max-h-48 resize-none bg-transparent px-1 focus:outline-none",
            "text-fg placeholder:text-fg/55",
            is_stacked
              ? "absolute bottom-1.5 left-3 right-3 min-h-[44px] w-[calc(100%-24px)] py-[10px] text-[15px] leading-[24px] touch:text-[16px] touch:leading-[24px] transition-[transform,clip-path] duration-[var(--duration-smooth)] ease-[var(--ease-out)] motion-reduce:transition-none"
              : "relative min-h-[40px] w-full self-center py-2 text-[15px] leading-[1.6] touch:text-[16px]",
          )}
          onChange={(event) => updateDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void handleSend();
            }
          }}
        />

        {is_generating ? (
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
            onClick={() => void handleSend()}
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

      {show_suggestions ? (
        /*
         * 手机用两列网格：四个快捷项排成整齐的 2×2，比自由换行（3+1）稳定。
         * 手机上整组排到输入胶囊上方（order-first），输入贴着底栏，拇指不挪手就能够到。
         */
        <div className="grid grid-cols-2 gap-2 max-md:order-first max-md:mb-1 md:flex md:flex-wrap md:items-center md:justify-center">
          {SUGGESTIONS.map((suggestion) => {
            const Icon = suggestion.icon;
            return (
              <button
                key={suggestion.label}
                type="button"
                onClick={() => applySuggestion(suggestion.prompt)}
                className={cn(
                  "inline-flex touch:h-11 items-center justify-center gap-1.5 rounded-pill bg-surface/80 px-3.5 py-2",
                  "text-[13px] text-fg transition-colors hover:bg-surface",
                )}
              >
                <Icon size={13} className="shrink-0 text-muted" />
                <span className="truncate">{suggestion.label}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      <AttachmentSheet
        open={is_sheet_open}
        on_open_change={setSheetOpen}
        on_pick={(source) => void handlePick(source)}
        disabled={is_extracting || is_generating}
      />
    </div>
  );
}
