import { useState, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { FileText, Layers, RefreshCw } from "lucide-react";
import type {
  ConversationNode,
  MessageBlock,
  ToolApprovalDecision,
  ToolApprovalRequest,
} from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { formatGenerationError } from "@/shared/lib/generation_error";
import { useLongPress } from "@/shared/lib/use_long_press";
import { Button } from "@/ui/primitives/button";
import { MarkdownContent } from "@/ui/primitives/markdown_content";
import { AnimatedBubble } from "./animated_bubble";
import { BranchSwitcher } from "./branch_switcher";
import { FeatureCardBlock } from "./feature_card_block";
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
  /** 仅助手消息注入：打开“查看过程”抽屉。 */
  on_view_process?: () => void;
  /** 仅当前轮次尚未结束（生成中或摘要行仍处于展示/退场态）时为 true：暂不显示底部操作栏。 */
  is_round_pending?: boolean;
  /** 占位于底部操作栏同高度槽位的常驻行为摘要行；摘要退场销毁后再显示操作按钮。 */
  summary_bar_slot?: ReactNode;
  /** 轮次结束后常驻显示的静态摘要行；展示在操作栏上方，不影响消息操作入口。 */
  persistent_summary_bar?: ReactNode;
  /** 当前展开「…」菜单的消息 id；同一时刻只允许一条。 */
  open_actions_node_id: string | null;
  on_actions_open_change: (node_id: string | null) => void;
  /** 历史列表等非当前 chat_store 会话的节点集合与动作覆盖。 */
  nodes?: ConversationNode[];
  on_edit?: (node_id: string, content: string) => Promise<boolean>;
  on_delete?: (node_id: string) => Promise<boolean>;
  on_regenerate?: (
    assistant_node_id: string,
    model_selection: ChatModelSelection,
  ) => Promise<void> | void;
  on_activate?: (node_id: string) => Promise<boolean> | void;
}

/**
 * 单条消息：
 * - 用户消息：深色气泡 + 附件标签；
 * - 助手消息：单轮支持多正文气泡与 AI 指定 item id 的功能卡片；
 * - 思考、工具调用、正文输出等中间过程不再在主对话流内展开，统一收进常驻摘要行与“查看过程”抽屉；
 * - 仅当存在等待用户确认的敏感工具审批时，就地展示审批卡片，决策后收起。
 */
export function MessageItem({
  node,
  is_generating,
  model_selection,
  pending_approval,
  on_resolve_approval,
  on_retry,
  on_view_process,
  is_round_pending = false,
  summary_bar_slot = null,
  persistent_summary_bar = null,
  open_actions_node_id,
  on_actions_open_change,
  nodes,
  on_edit,
  on_delete,
  on_regenerate,
  on_activate,
}: MessageItemProps) {
  const is_user = node.role === "user";
  const is_assistant = node.role === "assistant";
  const is_streaming = node.status === "streaming";
  const round_pending = is_assistant && (is_streaming || is_round_pending || Boolean(summary_bar_slot));
  const has_reasoning = is_assistant && (node.reasoningContent ?? "").trim().length > 0;
  const has_error_message = node.status === "error" && Boolean(node.errorMessage);
  const [menu_anchor, setMenuAnchor] = useState<{ x: number; y: number } | null>(null);

  function openMenuAt(x: number, y: number): void {
    setMenuAnchor({ x, y });
    on_actions_open_change(node.id);
  }

  const long_press = useLongPress({
    on_long_press: (point) => openMenuAt(point.x, point.y),
  });

  const bubble_menu_handlers = {
    onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("button, a, input, textarea")) {
        return;
      }
      long_press.onPointerDown(event);
    },
    onPointerMove: long_press.onPointerMove,
    onPointerUp: long_press.onPointerUp,
    onPointerCancel: long_press.onPointerCancel,
    onPointerLeave: long_press.onPointerLeave,
    onContextMenu: (event: MouseEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("button, a, input, textarea")) {
        return;
      }
      event.preventDefault();
      long_press.onPointerCancel();
      openMenuAt(event.clientX, event.clientY);
    },
  };

  // 结构化块列表：优先使用多气泡/功能卡片块；旧节点或未分段流式节点回退为单气泡。
  const blocks: MessageBlock[] = is_assistant ? resolveAssistantBlocks(node) : [];
  const has_visible_blocks = blocks.length > 0;
  const has_content = node.content.trim().length > 0 || has_visible_blocks;

  // 仅当有「等待审批」的工具调用归属本节点时，在主对话流内展示审批卡，避免卡住审批入口。
  const awaiting_call =
    is_assistant && pending_approval
      ? node.toolCalls.find(
          (call) =>
            call.id === pending_approval.toolCallId && call.status === "awaiting_approval",
        ) ?? null
      : null;

  // 本轮新增的记忆/日程快捷卡：去重已在功能卡片里渲染过的 item id，避免重复展示。
  const rendered_card_ids = new Set(
    blocks.flatMap((block) => (block.kind === "feature_card" ? block.itemIds : [])),
  );
  const saved_items =
    is_assistant && !is_streaming
      ? collectSavedItems(node.toolCalls).filter((item) => !rendered_card_ids.has(item.id))
      : [];

  // 流式阶段若还没有正文气泡也没有功能卡片且没有报错，不渲染空壳白卡——由下方的常驻行为摘要行承载状态反馈。
  const hide_empty_streaming_card =
    is_assistant && is_streaming && !has_visible_blocks && !has_error_message;

  const last_text_block_id = findLastTextBlockId(blocks);

  return (
    <div className={cn("group flex w-full gap-2.5", is_user ? "justify-end" : "justify-start")}>
      <div
        className={cn(
          "flex w-full min-w-0 max-w-full flex-col gap-2 md:max-w-[680px]",
          is_user ? "items-end" : "items-start",
        )}
      >
        {is_user ? (
          <AnimatedBubble
            align="end"
            clip_radius="22px 22px 8px 22px"
            className="rounded-[22px] rounded-br-[8px] bg-bubble-user text-bubble-user-fg"
            inner_class_name="px-4 py-2.5 text-[15px] leading-[1.7]"
            {...bubble_menu_handlers}
          >
            <p className="whitespace-pre-wrap break-words">{node.content}</p>
          </AnimatedBubble>
        ) : is_assistant ? (
          <>
            {blocks.map((block) =>
              block.kind === "text" ? (
                <AnimatedBubble
                  key={block.id}
                  align="start"
                  animate={is_streaming && block.id === last_text_block_id}
                  clip_radius="20px"
                  className="rounded-card bg-surface text-fg shadow-card"
                  inner_class_name="px-4 py-3 text-[15px] leading-[1.7]"
                  {...bubble_menu_handlers}
                >
                  <MarkdownContent
                    content={block.content}
                    is_streaming={is_streaming && block.id === last_text_block_id}
                  />
                </AnimatedBubble>
              ) : (
                <FeatureCardBlock
                  key={block.id}
                  card_type={block.cardType}
                  title={block.title}
                  item_ids={block.itemIds}
                />
              ),
            )}

            {awaiting_call ? (
              <div data-tool-call-id={awaiting_call.id} className="w-full">
                <ToolCallCard
                  tool_call={awaiting_call}
                  on_resolve_approval={on_resolve_approval}
                  approval_summary={pending_approval?.summary ?? null}
                />
              </div>
            ) : null}

            {!hide_empty_streaming_card && (!has_visible_blocks || has_error_message) ? (
              <AnimatedBubble
                align="start"
                className="rounded-card bg-surface text-fg shadow-card"
                inner_class_name="px-4 py-3 text-[15px] leading-[1.7]"
                {...bubble_menu_handlers}
              >
                {!has_visible_blocks && !has_error_message ? (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <EmptyContentLabel node={node} has_reasoning={has_reasoning} />
                    {on_view_process && has_reasoning ? (
                      <Button size="sm" variant="ghost" onClick={on_view_process}>
                        <Layers size={13} />
                        查看过程
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {has_error_message ? (
                  <div className="flex flex-col gap-1.5">
                    <p
                      title={node.errorMessage ?? undefined}
                      className="whitespace-pre-wrap break-words text-[13px] text-danger"
                    >
                      {formatGenerationError(node.errorMessage)}
                    </p>
                    {on_retry ? (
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
              </AnimatedBubble>
            ) : null}

            {saved_items.length > 0 ? <SavedItemsCards items={saved_items} /> : null}
          </>
        ) : (
          <AnimatedBubble
            align="start"
            className="rounded-card bg-surface/70 text-muted"
            inner_class_name="px-3 py-2 text-[15px] leading-[1.7]"
            {...bubble_menu_handlers}
          >
            {has_content ? (
              <p className="whitespace-pre-wrap break-words">{node.content}</p>
            ) : (
              <EmptyContentLabel node={node} has_reasoning={false} />
            )}
          </AnimatedBubble>
        )}

        {node.attachments.length > 0 ? (
          <div className={cn("flex max-w-full flex-wrap gap-1.5", is_user && "justify-end")}>
            {node.attachments.map((attachment, index) => {
              const image_count = attachment.images?.length ?? 0;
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
                  className="inline-flex max-w-[240px] items-center gap-1.5 rounded-pill bg-surface/80 px-2.5 py-1 text-[11.5px] text-fg-soft"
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

        {summary_bar_slot ? (
          summary_bar_slot
        ) : round_pending ? (
          <div
            aria-hidden="true"
            className="h-[var(--summary-bar-height)] w-full touch:min-h-11"
          />
        ) : !hide_empty_streaming_card ? (
          persistent_summary_bar ? (
            <div className="flex min-h-[var(--summary-bar-height)] w-full touch:min-h-11 items-center justify-between gap-2">
              <div className="min-w-0 flex-1">{persistent_summary_bar}</div>
              <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5 empty:hidden">
                {node.origin === "edited_copy" || node.origin === "copied" ? (
                  <MessageTag>基于旧内容生成</MessageTag>
                ) : null}
                {node.origin === "regenerated" ? <MessageTag>重新生成</MessageTag> : null}
                {node.status === "interrupted" ? <MessageTag>已中断</MessageTag> : null}
                {node.status === "error" ? <MessageTag tone="danger">生成失败</MessageTag> : null}
                <BranchSwitcher
                  node_id={node.id}
                  disabled={is_generating}
                  nodes={nodes}
                  on_activate={on_activate}
                />
              </div>
            </div>
          ) : (
            <div
              className={cn(
                "flex w-full flex-wrap items-center gap-1.5 empty:hidden",
                is_user && "justify-end",
              )}
            >
              {node.origin === "edited_copy" || node.origin === "copied" ? (
                <MessageTag>基于旧内容生成</MessageTag>
              ) : null}
              {node.origin === "regenerated" ? <MessageTag>重新生成</MessageTag> : null}
              {node.status === "interrupted" ? <MessageTag>已中断</MessageTag> : null}
              {node.status === "error" ? <MessageTag tone="danger">生成失败</MessageTag> : null}
              <BranchSwitcher
                node_id={node.id}
                disabled={is_generating}
                nodes={nodes}
                on_activate={on_activate}
              />
            </div>
          )
        ) : null}

        <MessageActions
          node={node}
          is_menu_open={open_actions_node_id === node.id}
          on_menu_open_change={(open) => on_actions_open_change(open ? node.id : null)}
          anchor_point={menu_anchor}
          is_generating={is_generating}
          model_selection={model_selection}
          on_view_process={is_assistant ? on_view_process : undefined}
          nodes={nodes}
          on_edit={on_edit}
          on_delete={on_delete}
          on_regenerate={on_regenerate}
        />
      </div>
    </div>
  );
}

function resolveAssistantBlocks(node: ConversationNode): MessageBlock[] {
  const raw_blocks = node.blocks ?? [];
  const filtered = raw_blocks.filter((block) =>
    block.kind === "text" ? block.content.trim().length > 0 : block.itemIds.length > 0,
  );
  if (filtered.length > 0) {
    return filtered;
  }
  if (node.content.trim().length > 0) {
    return [
      {
        kind: "text",
        id: `legacy_${node.id}`,
        content: node.content,
        createdAt: node.createdAt,
      },
    ];
  }
  return [];
}

function findLastTextBlockId(blocks: MessageBlock[]): string | null {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    if (blocks[i].kind === "text") {
      return blocks[i].id;
    }
  }
  return null;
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
        {has_reasoning ? "已停止，仅保留思考过程，未生成正文" : "已停止，未生成内容"}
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
        "inline-flex items-center rounded-pill bg-surface/70 px-2 text-[11px] leading-5",
        tone === "danger" ? "text-danger" : "text-muted",
      )}
    >
      {children}
    </span>
  );
}
