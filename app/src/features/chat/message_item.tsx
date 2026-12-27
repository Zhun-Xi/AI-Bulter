import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { Layers, RefreshCw } from "lucide-react";
import type {
  ConversationAttachment,
  ConversationNode,
  MessageBlock,
  ToolApprovalDecision,
  ToolApprovalRequest,
} from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { formatGenerationError } from "@/shared/lib/generation_error";
import { useLongPress } from "@/shared/lib/use_long_press";
import { useAppStore } from "@/stores/app_store";
import { Button } from "@/ui/primitives/button";
import { MarkdownContent } from "@/ui/primitives/markdown_content";
import { prefersReducedMotion } from "@/ui/motion/reduced_motion";
import {
  AttachmentFullscreenPreview,
  AttachmentTile,
  type FullscreenPreviewState,
} from "./attachment_tile";
import {
  flight_attachment_kind,
  is_image_attachment,
  resolve_attachment_preview_url,
  sort_attachments,
} from "./attachment_model";
import { AnimatedBubble } from "./animated_bubble";
import { BranchSwitcher } from "./branch_switcher";
import { FeatureCardBlock } from "./feature_card_block";
import { MESSAGE_CARD_RECIPES } from "./message_card_style";
import {
  cancel_message_flight,
  claim_message_flight,
  get_message_flight_snapshot,
  subscribe_message_flight,
} from "./message_flight";
import { take_promotion_flip_rect, type PromotionFlipRect } from "@/stores/chat_store";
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
  /** 与上一条连续的用户消息保持 6px 紧凑间距（抵消列表 gap-5 的 14px）。 */
  compact_top?: boolean;
  /** step 让位打断的本轮：不展示「已中断」标签与空内容提示。 */
  steered?: boolean;
  /** 当前展开「…」菜单的消息 id；同一时刻只允许一条。 */
  open_actions_node_id: string | null;
  on_actions_open_change: (node_id: string | null) => void;
  /** 所属会话 id；用于发送后认领消息飞行过渡的目标节点。 */
  conversation_id?: string | null;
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
  compact_top = false,
  steered = false,
  summary_bar_slot = null,
  persistent_summary_bar = null,
  open_actions_node_id,
  on_actions_open_change,
  conversation_id = null,
  nodes,
  on_edit,
  on_delete,
  on_regenerate,
  on_activate,
}: MessageItemProps) {
  const is_user = node.role === "user";
  const column_ref = useRef<HTMLDivElement | null>(null);
  const promotion_flip_rect_ref = useRef<PromotionFlipRect | null | undefined>(undefined);
  const [is_flight_target, setFlightTarget] = useState(false);
  const [preview, setPreview] = useState<FullscreenPreviewState | null>(null);
  const sorted_attachments = is_user ? sort_attachments(node.attachments) : [];
  const pushToast = useAppStore((state) => state.pushToast);
  const node_ref = useRef(node);
  node_ref.current = node;

  // 新用户节点挂载时尝试认领当前飞行；幂等，StrictMode 双挂载与快照刷新不会重复触发。
  // 用本地 state 在 layout 阶段同步隐藏真实气泡（先于绘制），避免等 store 订阅生效闪一帧。
  useLayoutEffect(() => {
    if (!is_user) {
      return;
    }
    const current = node_ref.current;
    const claimed = claim_message_flight({
      node_id: current.id,
      conversation_id: conversation_id ?? null,
      content: current.content,
      attachments: sort_attachments(current.attachments).map((attachment) => ({
        name: attachment.name,
        kind: flight_attachment_kind(attachment),
        image_count: attachment.images?.length ?? 0,
        preview_url: resolve_attachment_preview_url(attachment),
      })),
      created_at: current.createdAt,
    });
    if (claimed) {
      setFlightTarget(true);
    }
  }, [is_user, node.id, conversation_id]);

  // 飞行结束/取消/被替换后恢复真实气泡可见；兜底超时防止任何异常让气泡永久隐藏。
  useEffect(() => {
    if (!is_flight_target) {
      return;
    }
    const sync = (): void => {
      const flight = get_message_flight_snapshot();
      if (!flight || flight.target_node_id !== node.id) {
        setFlightTarget(false);
      }
    };
    sync();
    const unsubscribe = subscribe_message_flight(sync);
    const fallback_timer = window.setTimeout(() => {
      const flight = get_message_flight_snapshot();
      if (flight && flight.target_node_id === node.id) {
        cancel_message_flight(flight.id);
      }
      setFlightTarget(false);
    }, 5000);
    return () => {
      unsubscribe();
      window.clearTimeout(fallback_timer);
    };
  }, [is_flight_target, node.id]);

  // 批量转正：正式用户气泡挂载后从「待发送」气泡最后位置纯 transform FLIP 滑入当前位置，不碰布局。
  // 在 layout 阶段消费并缓存矩形（而非渲染体），避免并发渲染丢弃时提前消耗，且兼容 StrictMode 双挂载。
  useLayoutEffect(() => {
    if (!is_user) {
      return;
    }
    if (promotion_flip_rect_ref.current === undefined) {
      promotion_flip_rect_ref.current = take_promotion_flip_rect(node.id);
    }
    const flip_rect = promotion_flip_rect_ref.current;
    if (!flip_rect || prefersReducedMotion() || typeof Element.prototype.animate !== "function") {
      return;
    }
    const bubble_el = column_ref.current?.querySelector<HTMLElement>(".animated-bubble-outer");
    if (!bubble_el) {
      return;
    }
    const next = bubble_el.getBoundingClientRect();
    if (next.width <= 0 || next.height <= 0) {
      return;
    }
    const dx = flip_rect.left - next.left;
    const dy = flip_rect.top - next.top;
    const sx = flip_rect.width / next.width;
    const sy = flip_rect.height / next.height;
    if (Math.hypot(dx, dy) < 1 && Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) {
      return;
    }
    const animation = bubble_el.animate(
      [
        {
          transform: `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`,
          transformOrigin: "top left",
        },
        {
          transform: "translate3d(0px, 0px, 0px) scale(1, 1)",
          transformOrigin: "top left",
        },
      ],
      {
        duration: 460,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      },
    );
    return () => {
      animation.cancel();
    };
  }, [is_user, node.id]);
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

  // 流式阶段或 step 让位打断的空正文轮次不渲染空壳白卡——由常驻行为摘要行承载状态反馈。
  const hide_empty_streaming_card =
    is_assistant &&
    !has_visible_blocks &&
    !has_error_message &&
    (is_streaming || steered);

  const last_text_block_id = findLastTextBlockId(blocks);

  function previewSentAttachment(attachment: ConversationAttachment): void {
    if (!is_image_attachment(attachment)) {
      return;
    }
    const url = resolve_attachment_preview_url(attachment);
    if (!url) {
      pushToast("图片预览不可用，可能原文件已被移动或删除", "error");
      return;
    }
    setPreview({ name: attachment.name, url });
  }

  return (
    <div
      className={cn(
        "group flex w-full gap-2.5",
        is_user ? "justify-end" : "justify-start",
        compact_top && "-mt-3.5",
      )}
    >
      <div
        ref={column_ref}
        data-flight-node-id={is_user ? node.id : undefined}
        style={is_flight_target ? { visibility: "hidden" } : undefined}
        className={cn(
          "flex w-full min-w-0 max-w-full flex-col gap-2 md:max-w-[680px]",
          is_user ? "items-end" : "items-start",
        )}
      >
        {is_user ? (
          <>
            {sorted_attachments.length > 0 ? (
              <div className="flex max-w-full flex-wrap justify-end gap-2">
                {sorted_attachments.map((attachment, index) => (
                  <AttachmentTile
                    key={`${attachment.name}-${index}`}
                    attachment={attachment}
                    data-flight-attachment={index}
                    onDoubleClick={() => previewSentAttachment(attachment)}
                    className={cn(is_image_attachment(attachment) && "cursor-zoom-in")}
                  />
                ))}
              </div>
            ) : null}
            <AnimatedBubble
              align="end"
              clip_radius="22px 22px 8px 22px"
              className="rounded-[22px] rounded-br-[8px] bg-bubble-user text-bubble-user-fg"
              inner_class_name="px-4 py-2.5 text-[15px] leading-[1.7]"
              {...bubble_menu_handlers}
            >
              <p className="whitespace-pre-wrap break-words">{node.content}</p>
            </AnimatedBubble>
          </>
        ) : is_assistant ? (
          <>
            {blocks.map((block) =>
              block.kind === "text" ? (
                <AnimatedBubble
                  key={block.id}
                  align="start"
                  animate={is_streaming && block.id === last_text_block_id}
                  clip_radius={MESSAGE_CARD_RECIPES.content.clip_radius}
                  className={MESSAGE_CARD_RECIPES.content.shell_class}
                  inner_class_name={MESSAGE_CARD_RECIPES.content.inner_class}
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
                clip_radius={MESSAGE_CARD_RECIPES.content.clip_radius}
                className={MESSAGE_CARD_RECIPES.content.shell_class}
                inner_class_name={MESSAGE_CARD_RECIPES.content.inner_class}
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
            clip_radius={MESSAGE_CARD_RECIPES.muted.clip_radius}
            className={MESSAGE_CARD_RECIPES.muted.shell_class}
            inner_class_name={MESSAGE_CARD_RECIPES.muted.inner_class}
            {...bubble_menu_handlers}
          >
            {has_content ? (
              <p className="whitespace-pre-wrap break-words">{node.content}</p>
            ) : (
              <EmptyContentLabel node={node} has_reasoning={false} />
            )}
          </AnimatedBubble>
        )}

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
                {node.status === "interrupted" && !steered ? <MessageTag>已中断</MessageTag> : null}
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
              {node.status === "interrupted" && !steered ? <MessageTag>已中断</MessageTag> : null}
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
      <AttachmentFullscreenPreview preview={preview} on_close={() => setPreview(null)} />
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
