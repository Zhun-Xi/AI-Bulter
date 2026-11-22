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
import { ModelSelector } from "./model_selector";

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
  selected_config_id: string | null;
  on_select_config: (config_id: string) => void;
  on_manage_configs: () => void;
  show_suggestions?: boolean;
  /** 受控草稿；不传时使用组件内部状态。 */
  draft_text?: string;
  on_draft_change?: (text: string) => void;
  /** 临时会话下反转卡片黑白配色。 */
  is_inverted?: boolean;
}

/** 对话输入卡片：文本域、附件、模型选择与发送/停止。 */
export function ChatComposer({
  is_generating,
  on_send,
  on_stop,
  configs,
  selected_config_id,
  on_select_config,
  on_manage_configs,
  show_suggestions = false,
  draft_text,
  on_draft_change,
  is_inverted = false,
}: ChatComposerProps) {
  const [inner_draft, setInnerDraft] = useState("");
  const [attachments, setAttachments] = useState<UploadedDocument[]>([]);
  const [is_extracting, setExtracting] = useState(false);
  const [is_dragging, setDragging] = useState(false);
  const textarea_ref = useRef<HTMLTextAreaElement | null>(null);
  const pushToast = useAppStore((state) => state.pushToast);
  const is_controlled = draft_text !== undefined;
  const draft = is_controlled ? draft_text : inner_draft;
  const trimmed = draft.trim();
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
    setAttachments((previous) => {
      const next = [...previous, ...result.documents];
      if (next.length > MAX_ATTACHMENT_COUNT) {
        pushToast(`单条消息最多携带 ${MAX_ATTACHMENT_COUNT} 个附件`, "error");
        return next.slice(0, MAX_ATTACHMENT_COUNT);
      }
      return next;
    });
  }

  async function handlePick(): Promise<void> {
    // 生成中不打开文件选择：本轮回复尚未结束，新附件无法发送。
    if (is_extracting || is_generating) {
      return;
    }
    setExtracting(true);
    try {
      apply_pick_result(await pick_documents());
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "选择文件失败", "error");
    } finally {
      setExtracting(false);
    }
  }

  function removeAttachment(index: number): void {
    setAttachments((previous) => previous.filter((_, item_index) => item_index !== index));
  }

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
    const payload = submitted.map(({ name, text }) => ({ name, text }));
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
    <div className="relative w-full">
      {is_dragging ? (
        <div
          className={cn(
            "pointer-events-none fixed inset-3 z-50 flex items-center justify-center rounded-panel border-2 border-dashed",
            is_inverted
              ? "border-white/40 bg-black/50 text-white"
              : "border-accent bg-bg/90 text-fg",
          )}
        >
          <span className="text-[13px] font-medium">松开以添加文件</span>
        </div>
      ) : null}

      <div
        className={cn(
          "rounded-panel border shadow-card",
          "transition-[border-color,box-shadow] focus-within:shadow-float",
          is_inverted
            ? "border-[#2b2d33] bg-[#17181b] focus-within:border-[#3d4048]"
            : "border-line bg-bg focus-within:border-line-strong",
        )}
      >
        {attachments.length > 0 || is_extracting ? (
          <div className="flex flex-wrap gap-1.5 px-3 pt-3">
            {attachments.map((attachment, index) => (
              <span
                key={`${attachment.name}-${index}`}
                className={cn(
                  "inline-flex max-w-[220px] items-center gap-1.5 rounded-full border px-2 py-1 text-[11.5px]",
                  is_inverted
                    ? "border-[#3d4048] text-[#d5d8dd]"
                    : "border-line bg-canvas text-fg",
                )}
              >
                <FileText size={12} className="shrink-0" />
                <span className="truncate">{attachment.name}</span>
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
            "text-[14px] leading-[1.7] focus:outline-none max-md:text-[16px]",
            is_inverted
              ? "text-white caret-white placeholder:text-[#8b9098]"
              : "text-fg caret-fg placeholder:text-muted",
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
            title={is_generating ? "生成中无法添加附件" : "添加附件"}
            disabled={is_extracting || is_generating}
            onClick={() => void handlePick()}
            className={cn(
              "relative inline-flex size-8 shrink-0 items-center justify-center rounded-full border transition-colors max-md:size-11",
              "after:absolute after:-inset-1.5 after:content-['']",
              is_inverted
                ? "border-[#3d4048] text-[#d5d8dd] hover:bg-white/10"
                : "border-line text-muted hover:bg-canvas hover:text-fg",
              (is_extracting || is_generating) && "cursor-not-allowed opacity-60",
            )}
          >
            {is_extracting ? <Loader2 size={15} className="animate-spin" /> : <Plus size={16} />}
          </button>
          <div className="min-w-0 flex-1" />

          <ModelSelector
            configs={configs}
            selected_config_id={selected_config_id}
            on_select_config={on_select_config}
            on_manage_configs={on_manage_configs}
            is_inverted={is_inverted}
          />

          {is_generating ? (
            <button
              type="button"
              aria-label="停止生成"
              title="停止生成，已生成内容会保留"
              onClick={on_stop}
              className={cn(
                "relative inline-flex size-8 shrink-0 items-center justify-center rounded-[9px] transition-colors max-md:size-11",
                "after:absolute after:-inset-1.5 after:content-['']",
                is_inverted
                  ? "bg-white/10 text-white hover:bg-white/15"
                  : "bg-hover text-fg hover:bg-line",
              )}
            >
              <Square size={11} fill="currentColor" />
            </button>
          ) : (
            <button
              type="button"
              aria-label="发送"
              title={can_send ? "发送" : "请输入消息或添加附件后再发送"}
              disabled={!can_send}
              onClick={handleSend}
              className={cn(
                "relative inline-flex size-8 shrink-0 items-center justify-center rounded-[9px] transition-colors max-md:size-11",
                "after:absolute after:-inset-1.5 after:content-['']",
                can_send
                  ? "bg-accent-soft text-accent-fg hover:bg-[#b6efd0] active:bg-[#a9ebc8]"
                  : is_inverted
                    ? "cursor-not-allowed bg-white/10 text-white/35"
                    : "cursor-not-allowed bg-canvas text-muted/70",
              )}
            >
              <ArrowUp size={16} strokeWidth={2.2} />
            </button>
          )}
        </div>
      </div>

      {show_suggestions ? (
        <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
          {SUGGESTIONS.map((suggestion) => {
            const Icon = suggestion.icon;
            return (
              <button
                key={suggestion.label}
                type="button"
                onClick={() => applySuggestion(suggestion.prompt)}
                className={cn(
                  "inline-flex h-8 items-center gap-1.5 rounded-full border border-line bg-bg px-3.5",
                  // 窄屏把气泡补到 44px 触控目标，桌面端保持紧凑。
                  "max-md:h-11 max-md:px-4",
                  "text-[12px] text-fg transition-colors hover:border-line-strong hover:bg-canvas",
                )}
              >
                <Icon size={12} className="text-muted" />
                {suggestion.label}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
