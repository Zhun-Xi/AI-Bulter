import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Brain, ChevronRight, FileText, RefreshCw, Wrench } from "lucide-react";
import type {
  ConversationNode,
  ToolApprovalDecision,
  ToolApprovalRequest,
} from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { Collapse } from "@/shared/ui/collapse";
import { formatGenerationError } from "@/shared/lib/generation_error";
import { Button } from "@/shared/ui/button";
import { MarkdownContent } from "@/shared/ui/markdown_content";
import { BranchSwitcher } from "./branch_switcher";
import { MessageActions } from "./message_actions";
import type { ChatModelSelection } from "./model_selector";
import { collectSavedItems, SavedItemsCards } from "./saved_items_card";
import { ToolCallCard } from "./tool_call_card";

export interface MessageItemProps {
  node: ConversationNode;
  is_generating: boolean;
  model_selection: ChatModelSelection;
  pending_approval: ToolApprovalRequest | null;
  on_resolve_approval: (decision: ToolApprovalDecision) => Promise<boolean>;
  /** 仅助手消息生成失败时注入，走现有的重新生成分支逻辑。 */
  on_retry?: () => void;
  /** 当前展开「…」菜单的消息 id；同一时刻只允许一条。 */
  open_actions_node_id: string | null;
  on_actions_open_change: (node_id: string | null) => void;
}

/** 单条消息：内容块 + 标签 + 工具卡片 + 分支切换 + 悬浮操作区。 */
export function MessageItem({
  node,
  is_generating,
  model_selection,
  pending_approval,
  on_resolve_approval,
  on_retry,
  open_actions_node_id,
  on_actions_open_change,
}: MessageItemProps) {
  const is_user = node.role === "user";
  const is_assistant = node.role === "assistant";
  const is_streaming = node.status === "streaming";
  const has_content = node.content.trim().length > 0;
  const has_reasoning = is_assistant && (node.reasoningContent ?? "").trim().length > 0;
  const has_tool_calls = node.toolCalls.length > 0;
  const has_error_message = node.status === "error" && Boolean(node.errorMessage);
  // 本次对话新增的记忆 / 日程；由工具结果解析而来，无需额外请求。
  // 流式过程中工具结果还在变，确实定稿后再算，避免卡片闪烁。
  const saved_items =
    is_assistant && !is_streaming ? collectSavedItems(node.toolCalls) : [];
  // 只有思考、没有正文时被停止：展开思考区，明确告知未生成正文。
  const is_reasoning_only_stop =
    node.status === "interrupted" && !has_content && has_reasoning;

  return (
    <div
      className={cn(
        "group flex w-full gap-2.5",
        is_user ? "justify-end" : "justify-start",
      )}
    >
      {is_assistant ? (
        <span className="mt-1 flex size-6 shrink-0 items-center justify-center rounded-full bg-canvas text-[10px] font-semibold tracking-tight text-fg">
          AI
        </span>
      ) : null}

      <div
        className={cn(
          "flex min-w-0 max-w-full flex-col gap-1.5 md:max-w-[680px]",
          is_user && "items-end",
        )}
      >
        {has_reasoning ? (
          <ReasoningBlock
            text={node.reasoningContent}
            is_streaming={is_streaming}
            default_open={is_reasoning_only_stop}
          />
        ) : null}
        {node.toolCalls.length > 0 ? (
          <ToolCallsGroup
            tool_calls={node.toolCalls}
            is_node_streaming={is_streaming}
            is_generating={is_generating}
            pending_approval={pending_approval}
            on_resolve_approval={on_resolve_approval}
          />
        ) : null}
        <div
          className={cn(
            "max-w-full break-words text-[14px] leading-[1.75]",
            is_user && "rounded-2xl rounded-br-md bg-[#f1f2f4] px-4 py-2.5 text-fg",
            is_assistant && "px-0.5 py-0.5 text-fg",
            !is_user && !is_assistant && "rounded-card border border-line bg-canvas px-3 py-2 text-muted",
          )}
        >
          {has_content ? (
            is_assistant ? (
              <MarkdownContent content={node.content} is_streaming={is_streaming} />
            ) : (
              <p className="whitespace-pre-wrap break-words">{node.content}</p>
            )
          ) : has_error_message || has_tool_calls ? null : (
            <EmptyContentLabel node={node} has_reasoning={has_reasoning} />
          )}
          {has_error_message ? (
            <div className={cn("flex flex-col gap-1.5", has_content && "mt-1.5")}>
              <p
                title={node.errorMessage ?? undefined}
                className="whitespace-pre-wrap break-words text-[12.5px] text-danger"
              >
                {formatGenerationError(node.errorMessage)}
              </p>
              {is_assistant && on_retry ? (
                <div>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={is_generating}
                    onClick={on_retry}
                  >
                    <RefreshCw size={13} />
                    重试
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
          {is_streaming && !(is_assistant && has_content) ? (
            <span
              aria-hidden="true"
              className="ml-1 inline-block h-4 w-1 animate-pulse rounded-sm bg-fg/50 align-middle"
            />
          ) : null}
        </div>

        {/* 本轮新增的记忆/日程与「也加进日程」等快捷卡片放在正文之后：
            它们是这一轮结果的延伸操作，挡在回答前面会打断阅读。 */}
        {saved_items.length > 0 ? <SavedItemsCards items={saved_items} /> : null}

        {node.attachments.length > 0 ? (
          <div
            className={cn(
              "flex max-w-full flex-wrap gap-1.5",
              is_user && "justify-end",
            )}
          >
            {node.attachments.map((attachment, index) => {
              const image_count = attachment.images?.length ?? 0;
              // 图片附件没有字符数，标题不能一律写「0 字」。
              const title =
                attachment.kind === "image" || attachment.kind === "video"
                  ? `${attachment.name} · ${attachment.kind === "video" ? "视频" : "图片"}`
                  : `${attachment.name} · ${attachment.text.length} 字${
                      image_count > 0 ? ` · 含 ${image_count} 张图片` : ""
                    }`;
              return (
                <span
                  key={`${attachment.name}-${index}`}
                  title={title}
                  className="inline-flex max-w-[240px] items-center gap-1.5 rounded-full border border-line bg-canvas px-2.5 py-1 text-[11.5px] text-muted"
                >
                  <FileText size={12} className="shrink-0" />
                  <span className="truncate">{attachment.name}</span>
                  {image_count > 0 ? (
                    <span className="shrink-0 text-[10.5px]">图片 × {image_count}</span>
                  ) : null}
                </span>
              );
            })}
          </div>
        ) : null}

        <div
          className={cn(
            "flex min-h-6 flex-wrap items-center gap-1.5",
            is_user && "justify-end",
          )}
        >
          {node.origin === "edited_copy" || node.origin === "copied" ? (
            <MessageTag>基于旧内容生成</MessageTag>
          ) : null}
          {node.origin === "regenerated" ? <MessageTag>重新生成</MessageTag> : null}
          {node.status === "interrupted" ? <MessageTag>已中断</MessageTag> : null}
          {node.status === "error" ? <MessageTag tone="danger">生成失败</MessageTag> : null}
          {is_streaming ? (
            <MessageTag>
              <span className="mr-1 inline-block size-1.5 animate-pulse rounded-full bg-muted" />
              正在生成
            </MessageTag>
          ) : null}

          <BranchSwitcher node_id={node.id} disabled={is_generating} />
          <MessageActions
            node={node}
            is_menu_open={open_actions_node_id === node.id}
            on_menu_open_change={(open) => on_actions_open_change(open ? node.id : null)}
            is_generating={is_generating}
            model_selection={model_selection}
          />
        </div>
      </div>
    </div>
  );
}

/**
 * 一条消息里的连续工具调用组。
 *
 * 生成过程中保持展开（实时看每个工具的执行状态）；回答结束后自动折叠成
 * 一行摘要，用户点击摘要可随时展开/收起。有正在执行或待审批的调用时强制展开，
 * 避免审批入口被折进摘要里。
 */
function ToolCallsGroup({
  tool_calls,
  is_node_streaming,
  is_generating,
  pending_approval,
  on_resolve_approval,
}: {
  tool_calls: ConversationNode["toolCalls"];
  is_node_streaming: boolean;
  is_generating: boolean;
  pending_approval: ToolApprovalRequest | null;
  on_resolve_approval: (decision: ToolApprovalDecision) => Promise<boolean>;
}) {
  const has_active_call = tool_calls.some(
    (tool_call) => tool_call.status === "running" || tool_call.status === "awaiting_approval",
  );
  const [expanded, setExpanded] = useState(
    is_node_streaming || is_generating || has_active_call,
  );
  const error_count = tool_calls.filter((tool_call) => tool_call.status === "error").length;
  const denied_count = tool_calls.filter((tool_call) => tool_call.status === "denied").length;

  // 回答结束（节点流式结束、无活跃调用、无待审批）时自动折叠；
  // 出现待审批卡则立刻展开，保证审批入口可见。
  useEffect(() => {
    if (has_active_call || pending_approval) {
      setExpanded(true);
      return;
    }
    if (!is_node_streaming && !is_generating) {
      setExpanded(false);
    }
  }, [has_active_call, pending_approval, is_node_streaming, is_generating]);

  // 摘要行共用：失败与被拒绝都要在折叠态可见，避免用户以为全部成功。
  const summary = (
    <>
      <Wrench size={12} className="shrink-0" />
      <span>
        {tool_calls.length} 次工具调用
        {error_count > 0 ? <span className="text-danger"> · {error_count} 个失败</span> : null}
        {denied_count > 0 ? <span className="text-danger"> · {denied_count} 个已拒绝</span> : null}
      </span>
    </>
  );

  return (
    <div className="flex flex-col gap-1.5">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className={cn(
          "flex items-center gap-1.5 self-start rounded-control border border-line bg-canvas px-2.5 py-1.5",
          "text-[12px] text-muted transition-colors hover:border-line-strong hover:text-fg",
          "touch:min-h-11",
        )}
      >
        {summary}
        <ChevronRight
          size={13}
          className={cn(
            "shrink-0 transition-transform duration-200",
            expanded && "rotate-90",
          )}
        />
      </button>
      {/* 展开列表高度过渡；流式期间为 0，避免与自动贴底抢时序。 */}
      <Collapse open={expanded} duration={is_node_streaming ? 0 : 200}>
        <div className="flex flex-col gap-1.5">
          {tool_calls.map((tool_call) => (
            // data 属性供 MessageList 定位审批卡并滚动到完整可见。
            <div key={tool_call.id} data-tool-call-id={tool_call.id}>
              <ToolCallCard
                tool_call={tool_call}
                on_resolve_approval={
                  pending_approval?.toolCallId === tool_call.id
                    ? on_resolve_approval
                    : undefined
                }
                approval_summary={
                  pending_approval?.toolCallId === tool_call.id
                    ? pending_approval?.summary ?? null
                    : null
                }
              />
            </div>
          ))}
        </div>
      </Collapse>
    </div>
  );
}

function ReasoningBlock({
  text,
  is_streaming,
  default_open = false,
}: {
  text: string;
  is_streaming: boolean;
  default_open?: boolean;
}) {
  const [is_open, setOpen] = useState(default_open);
  /** 用户是否手动干预过：干预后不再被「流式自动展开」覆盖。 */
  const is_user_controlled = useRef(false);

  // 停止时从「生成中」切到「仅思考」需要自动展开，不能让内容藏在折叠区里。
  useEffect(() => {
    if (default_open) {
      setOpen(true);
    }
  }, [default_open]);

  /**
   * 流式期间自动展开思考区。
   *
   * 原来的行为是全程折叠、只露一行「思考中…」——真模型推理要几秒到几十秒，
   * 用户扫一眼只会看到「AI 没在想过」。展开后能实时看到推理在往下写。
   * 一旦用户自己点过收起/展开，就不再自动干预。
   */
  useEffect(() => {
    if (is_streaming && !is_user_controlled.current) {
      setOpen(true);
    }
  }, [is_streaming]);

  function handleToggle(): void {
    is_user_controlled.current = true;
    setOpen((value) => !value);
  }

  return (
    <div className="w-full overflow-hidden rounded-card border border-line bg-canvas/60">
      <button
        type="button"
        aria-expanded={is_open}
        aria-label={is_open ? "收起思考过程" : "展开思考过程"}
        onClick={handleToggle}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-[12px] text-muted transition-colors hover:text-fg touch:min-h-11"
      >
        <ChevronRight
          size={12}
          className={cn("shrink-0 transition-transform", is_open && "rotate-90")}
        />
        <Brain size={12} className="shrink-0" />
        <span>{is_streaming ? "思考中…" : "思考过程"}</span>
        {is_streaming ? (
          <span className="ml-1 inline-block size-1.5 animate-pulse rounded-full bg-muted" />
        ) : null}
      </button>
      {/*
        思考区高度过渡；流式期间时长为 0，避免与消息列表的自动贴底抢时序。
        内容常挂载，收起时由 Collapse 的 inert 挡住键盘与读屏。
      */}
      <Collapse open={is_open} duration={is_streaming ? 0 : 200}>
        <div className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words border-t border-line/70 px-2.5 py-2 text-[12.5px] leading-[1.7] text-muted">
          {text}
        </div>
      </Collapse>
    </div>
  );
}

function EmptyContentLabel({
  node,
  has_reasoning,
}: {
  node: ConversationNode;
  has_reasoning: boolean;
}) {
  if (node.status === "streaming") {
    return <span className="animate-pulse text-muted">正在生成…</span>;
  }
  if (node.status === "error") {
    return <span className="text-muted">本次生成失败，未产生内容。可尝试重新生成。</span>;
  }
  if (node.status === "interrupted") {
    return (
      <span className="text-muted">
        {has_reasoning
          ? "已停止，仅保留思考过程，未生成正文"
          : "已停止，未生成内容"}
      </span>
    );
  }
  return <span className="text-muted">（空消息）</span>;
}

function MessageTag({
  children,
  tone = "muted",
}: {
  children: ReactNode;
  tone?: "muted" | "danger";
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full bg-canvas px-2 text-[10.5px] leading-5",
        tone === "danger" ? "text-danger" : "text-muted",
      )}
    >
      {children}
    </span>
  );
}
