import { useEffect, useRef, useState } from "react";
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
} from "@/api/document_api";
import { cn } from "@/shared/lib/cn";
import { useAppStore } from "@/stores/app_store";
import { ModelSelector, type ChatModelSelection } from "./model_selector";
import { COMPOSE_DRAFT_EVENT } from "./saved_items_card";

const MAX_ATTACHMENT_COUNT = 10;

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

/** 对话输入卡片：文本域、附件、模型选择与发送/停止。 */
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
  const textarea_ref = useRef<HTMLTextAreaElement | null>(null);
  /** 系统文件对话框是否已打开；用于拦住重复触发。 */
  const is_picking_ref = useRef(false);
  const pushToast = useAppStore((state) => state.pushToast);
  const is_controlled = draft_text !== undefined;
  const draft = is_controlled ? draft_text : inner_draft;
  const trimmed = draft.trim();
  // 没有任何模型配置时，发送必然失败（后端返回 notConfigured）。
  // 与其让用户点了才知道，不如把按钮换成「去配置模型」。
  const has_model_config = configs.length > 0;
  const needs_model_config = !has_model_config && (Boolean(trimmed) || attachments.length > 0);
  const can_send =
    (Boolean(trimmed) || attachments.length > 0) && !is_generating && !is_extracting;

  function updateDraft(next: string): void {
    if (is_controlled) {
      on_draft_change?.(next);
      return;
    }
    setInnerDraft(next);
  }

  function apply_pick_result(result: DocumentPickResult): void {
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
    const accepted = filter_by_model_capability(result.documents);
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
  function filter_by_model_capability(documents: UploadedDocument[]): UploadedDocument[] {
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

  async function handlePick(): Promise<void> {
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
      const result = await pick_documents(() => setExtracting(true));
      apply_pick_result(result);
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
              .then(apply_pick_result)
              .catch((error: unknown) => {
                pushToast(
                  error instanceof Error ? error.message : "解析文件失败",
                  "error",
                );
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
        .then(apply_pick_result)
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
    const element = textarea_ref.current;
    if (!element) {
      return;
    }
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 192)}px`;
  }, [draft]);

  async function handleSend(): Promise<void> {
    if (!can_send) {
      return;
    }
    const content = trimmed;
    const submitted = attachments;
    // kind/mimeType 必须一起带上：后端按 kind 区分文本与多模态媒体，
    // 只传 name/text 会让图片退化成空文本附件。
    // images 是文档内嵌图片的落盘元信息，不带则后端收不到图片归属。
    const payload = submitted.map(({ name, text, sourcePath, kind, mimeType, images }) => ({
      name,
      text,
      sourcePath: sourcePath ?? null,
      kind: kind ?? "text",
      mimeType: mimeType ?? null,
      images: images ?? [],
    }));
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
    <div className="relative flex w-full flex-col">
      {is_dragging ? (
        <div
          className={cn(
            "pointer-events-none fixed inset-3 z-50 flex items-center justify-center rounded-panel border-2 border-dashed",
            "border-line-strong bg-bg/90 text-fg",
            // 提示层只是状态反馈：淡入 + 极轻微放大，且不拦截 drop。
            "animate-in fade-in-0 zoom-in-95 duration-150",
          )}
        >
          <span className="text-[13px] font-medium">松开以添加文件</span>
        </div>
      ) : null}

      <div
        className={cn(
          "rounded-panel border border-line bg-bg shadow-card",
          "transition-[border-color,box-shadow] focus-within:border-line-strong focus-within:shadow-float",
        )}
      >
        {attachments.length > 0 || is_extracting ? (
          <div className="flex flex-wrap gap-1.5 px-3 pt-3">
            {attachments.map((attachment, index) => (
              <span
                key={`${attachment.name}-${index}`}
                className={cn(
                  "inline-flex max-w-[220px] items-center gap-1.5 rounded-full border px-2 py-1 text-[11.5px]",
                  "border-line bg-canvas text-fg",
                )}
              >
                <FileText size={12} className="shrink-0" />
                <span className="truncate">{attachment.name}</span>
                {attachment.images?.length ? (
                  // 图片数与页码是用户判断「这份文档带图」的唯一线索，必须显式标出。
                  <span className="shrink-0 rounded-full bg-line px-1.5 text-[10.5px] text-muted">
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

        <textarea
          ref={textarea_ref}
          value={draft}
          rows={1}
          aria-label="消息内容"
          placeholder="输入消息，或试试下面的快捷指令"
          className={cn(
            "block max-h-48 min-h-[56px] w-full resize-none bg-transparent px-4 pb-1.5 pt-4",
            "text-[14px] leading-[1.7] focus:outline-none touch:text-[16px]",
            "text-fg caret-fg placeholder:text-muted",
          )}
          onChange={(event) => updateDraft(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              handleSend();
            }
          }}
        />

        <div className="flex items-center gap-1 px-3 pb-3 pt-0.5">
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
            onClick={() => void handlePick()}
            className={cn(
              "relative inline-flex size-8 touch:min-h-11 touch:min-w-11 shrink-0 items-center justify-center rounded-full border transition-colors",
              "after:absolute after:-inset-1.5 after:content-['']",
              "border-line text-muted hover:bg-canvas hover:text-fg",
              (is_extracting || is_generating) && "cursor-not-allowed opacity-60",
            )}
          >
            {is_extracting || is_picking ? (
              <Loader2 size={15} className="animate-spin" />
            ) : (
              <Plus size={16} />
            )}
          </button>
          {is_picking ? (
            <span
              className="ml-1 min-w-0 truncate text-[11.5px] text-muted"
              title="正在打开文件选择…"
            >
              正在打开…
            </span>
          ) : null}
          <div className="min-w-0 flex-1" />

          <ModelSelector
            configs={configs}
            selection={selection}
            on_selection_change={on_selection_change}
            on_manage_configs={on_manage_configs}
          />

          {is_generating ? (
            <button
              type="button"
              aria-label="停止生成"
              title="停止生成，已生成内容会保留"
              onClick={on_stop}
              className={cn(
                "relative inline-flex size-8 touch:min-h-11 touch:min-w-11 shrink-0 items-center justify-center rounded-[9px] transition-colors",
                "after:absolute after:-inset-1.5 after:content-['']",
                "bg-hover text-fg hover:bg-line",
              )}
            >
              <Square size={11} fill="currentColor" />
            </button>
          ) : needs_model_config ? (
            <button
              type="button"
              title="尚未配置模型，点击前往设置"
              onClick={on_manage_configs}
              className="inline-flex h-8 touch:min-h-11 shrink-0 items-center gap-1 rounded-[9px] border border-line bg-canvas px-2.5 text-[12px] text-fg transition-colors hover:border-line-strong hover:bg-hover"
            >
              去配置模型
            </button>
          ) : (
            <button
              type="button"
              aria-label="发送"
              title={can_send ? "发送" : "请输入消息或添加附件后再发送"}
              disabled={!can_send}
              onClick={handleSend}
              className={cn(
                "relative inline-flex size-8 touch:min-h-11 touch:min-w-11 shrink-0 items-center justify-center rounded-[9px] transition-colors",
                "after:absolute after:-inset-1.5 after:content-['']",
                can_send
                  ? "bg-fg text-bg hover:bg-fg/90 active:bg-fg/80"
                  : "cursor-not-allowed bg-canvas text-muted/70",
              )}
            >
              <ArrowUp size={16} strokeWidth={2.2} />
            </button>
          )}
        </div>
      </div>

      {show_suggestions ? (
        /*
         * 手机用两列网格：四个快捷项排成整齐的 2×2，比自由换行（3+1）稳定。
         * 手机上整组排到输入卡片上方（order-first）：输入框贴着底部导航栏，
         * 拇指不挪手就能够到；快捷指令作为辅助内容让到上面。
         */
        <div className="mt-3 grid grid-cols-2 gap-2 max-md:order-first max-md:mb-3 max-md:mt-0 md:flex md:flex-wrap md:items-center md:justify-center">
          {SUGGESTIONS.map((suggestion) => {
            const Icon = suggestion.icon;
            return (
              <button
                key={suggestion.label}
                type="button"
                onClick={() => applySuggestion(suggestion.prompt)}
                className={cn(
                  "inline-flex h-8 items-center justify-center gap-1.5 rounded-full border border-line bg-bg px-3.5",
                  // 触控环境把气泡补到 44px 触控目标，桌面端保持紧凑。
                  "touch:h-11 touch:px-4",
                  "text-[12px] text-fg transition-colors hover:border-line-strong hover:bg-canvas",
                )}
              >
                <Icon size={12} className="shrink-0 text-muted" />
                <span className="truncate">{suggestion.label}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
