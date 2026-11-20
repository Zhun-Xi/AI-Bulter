import { useEffect, useRef, useState } from "react";
import { ArrowUp, History, Lightbulb, ListTodo, PenLine, Square, Wrench } from "lucide-react";
import type { ModelConfigView } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { ModelSelector } from "./model_selector";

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
  is_demo_tool_enabled: boolean;
  on_toggle_demo_tool: (enabled: boolean) => void;
  /** 返回 `false` 表示发送失败，此时会把内容回填到输入框。 */
  on_send: (content: string) => boolean | Promise<boolean>;
  on_stop: () => void;
  configs: ModelConfigView[];
  selected_config_id: string | null;
  on_select_config: (config_id: string) => void;
  show_suggestions?: boolean;
  /** 受控草稿；不传时使用组件内部状态。 */
  draft_text?: string;
  on_draft_change?: (text: string) => void;
  /** 临时会话下反转卡片黑白配色。 */
  is_inverted?: boolean;
}

/** 对话输入卡片：文本域、工具演示、模型选择与发送/停止。 */
export function ChatComposer({
  is_generating,
  is_demo_tool_enabled,
  on_toggle_demo_tool,
  on_send,
  on_stop,
  configs,
  selected_config_id,
  on_select_config,
  show_suggestions = false,
  draft_text,
  on_draft_change,
  is_inverted = false,
}: ChatComposerProps) {
  const [inner_draft, setInnerDraft] = useState("");
  const textarea_ref = useRef<HTMLTextAreaElement | null>(null);
  const is_controlled = draft_text !== undefined;
  const draft = is_controlled ? draft_text : inner_draft;
  const trimmed = draft.trim();
  const can_send = Boolean(trimmed) && !is_generating;

  function updateDraft(next: string): void {
    if (is_controlled) {
      on_draft_change?.(next);
      return;
    }
    setInnerDraft(next);
  }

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
    // 先清空避免重复提交；失败时回填，草稿是空会话场景下的唯一副本。
    updateDraft("");
    let succeeded = false;
    try {
      succeeded = await on_send(content);
    } catch {
      succeeded = false;
    }
    if (!succeeded) {
      updateDraft(content);
    }
  }

  function applySuggestion(prompt: string): void {
    updateDraft(prompt);
    textarea_ref.current?.focus();
  }

  return (
    <div className="w-full">
      <div
        className={cn(
          "rounded-panel border shadow-card",
          "transition-[border-color,box-shadow] focus-within:shadow-float",
          is_inverted
            ? "border-[#2b2d33] bg-[#17181b] focus-within:border-[#3d4048]"
            : "border-line bg-bg focus-within:border-line-strong",
        )}
      >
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
            role="switch"
            aria-checked={is_demo_tool_enabled}
            title="开启后回复下方会展示一条示例工具调用，不执行真实工具"
            onClick={() => on_toggle_demo_tool(!is_demo_tool_enabled)}
            className={cn(
              "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[11.5px] transition-colors",
              is_demo_tool_enabled
                ? "bg-accent-soft text-accent-fg"
                : is_inverted
                  ? "text-[#9aa0a8] hover:bg-white/10 hover:text-white"
                  : "text-muted hover:bg-canvas hover:text-fg",
            )}
          >
            <Wrench size={12} />
            <span className="whitespace-nowrap">工具调用演示</span>
            <span
              className={cn(
                "size-1.5 rounded-full",
                is_demo_tool_enabled
                  ? "bg-accent"
                  : is_inverted
                    ? "bg-white/25"
                    : "bg-line-strong",
              )}
            />
          </button>

          <div className="min-w-0 flex-1" />

          <ModelSelector
            configs={configs}
            selected_config_id={selected_config_id}
            on_select_config={on_select_config}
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
              title={can_send ? "发送" : "请输入消息后再发送"}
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
