import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MessageSquare } from "lucide-react";
import type { ConversationNode, SummaryItem } from "@/types/domain";
import { useChatStore, selectActivePath } from "@/stores/chat_store";
import { EmptyState, Skeleton } from "@/ui/primitives/feedback";
import { ElasticScrollView } from "@/ui/primitives/elastic_scroll";
import { ChatColumnWidthProvider, type ChatColumnWidthStore } from "./animated_bubble";
import { get_message_flight_snapshot } from "./message_flight";
import { MessageItem } from "./message_item";
import { animate_scroll_to_bottom, type SmoothScrollHandle } from "./smooth_scroll";
import type { ChatModelSelection } from "./model_selector";
import { ProcessDrawer, type ProcessRoundArchive } from "./process_drawer";
import { ScrollToBottomButton, useScrollToBottom } from "./scroll_to_bottom_button";
import { SummaryBar } from "./summary_bar";
import { resolveNodeProcessItems } from "./summary_icons";
import { useSummaryQueue } from "./summary_queue";

export interface MessageListProps {
  model_selection: ChatModelSelection;
  /** 是否在顶部预留悬浮标题栏偏移（默认 true；有顶部状态横幅时由横幅承接）。 */
  top_offset?: boolean;
}

const NEAR_BOTTOM_THRESHOLD_PX = 96;

function resolveFinalSummaryItem(node: ConversationNode): SummaryItem | null {
  const items = resolveNodeProcessItems(node);
  return items.length > 0 ? items[items.length - 1] : null;
}

/**
 * 仅渲染活跃分支：活跃节点回溯到根。
 *
 * - 主对话流只展示用户消息、AI 正文气泡（单轮可多个）、功能卡片以及本轮处理期间的常驻行为摘要行；
 * - 点击常驻摘要行或消息菜单「查看过程」打开只读过程抽屉，不在主对话流重绘高度展开过程；
 * - 消息列表不做任何 layout / FLIP 动画，避免和 `scrollHeight` 贴底抢时序。
 */
export function MessageList({ model_selection, top_offset = true }: MessageListProps) {
  const nodes = useChatStore((state) => state.nodes);
  const conversation_id = useChatStore((state) => state.conversation_id);
  const active_node_id = useChatStore((state) => state.active_node_id);
  const assistant_node_id = useChatStore((state) => state.assistant_node_id);
  const is_loading = useChatStore((state) => state.is_loading);
  const is_generating = useChatStore((state) => state.is_generating);
  const pending_approval = useChatStore((state) => state.pending_approval);
  const process_settings = useChatStore((state) => state.process_settings);
  const resolveToolApproval = useChatStore((state) => state.resolveToolApproval);
  const regenerateMessage = useChatStore((state) => state.regenerateMessage);

  // 消息「…」菜单的单一打开来源：同一时刻只允许一条消息的菜单展开。
  const [open_actions_node_id, setOpenActionsNodeId] = useState<string | null>(null);
  // “查看过程”抽屉状态：记录打开的轮次 id（null 表示关闭）。
  const [drawer_round_id, setDrawerRoundId] = useState<string | null>(null);

  const active_path = useMemo(
    () => selectActivePath({ nodes, active_node_id }),
    [nodes, active_node_id],
  );

  // 按轮次归档当前分支上的所有助手过程，供“查看过程”抽屉切换查看。
  const process_rounds = useMemo<ProcessRoundArchive[]>(() => {
    const rounds: ProcessRoundArchive[] = [];
    let round_index = 0;
    for (let i = 0; i < active_path.length; i += 1) {
      const node = active_path[i];
      if (node.role !== "assistant") {
        continue;
      }
      round_index += 1;
      const previous = i > 0 ? active_path[i - 1] : null;
      const user_prompt =
        previous && previous.role === "user" ? previous.content.trim().slice(0, 48) : "";
      rounds.push({
        roundId: node.id,
        roundIndex: round_index,
        userPrompt: user_prompt,
        isStreaming: node.status === "streaming",
        items: resolveNodeProcessItems(node),
      });
    }
    return rounds;
  }, [active_path]);

  // 当前正在处理的轮次节点（按 roundId 隔离动态摘要队列）。
  const active_streaming_node = useMemo(() => {
    if (assistant_node_id) {
      const direct = active_path.find((node) => node.id === assistant_node_id);
      if (direct && direct.role === "assistant") {
        return direct;
      }
    }
    const tail = active_path[active_path.length - 1];
    if (tail && tail.role === "assistant" && (tail.status === "streaming" || is_generating)) {
      return tail;
    }
    return null;
  }, [active_path, assistant_node_id, is_generating]);

  const active_round_id = active_streaming_node?.id ?? null;
  const is_round_active = Boolean(
    active_streaming_node &&
      (active_streaming_node.status === "streaming" || is_generating),
  );
  const active_round_items = useMemo(
    () => (active_streaming_node ? (active_streaming_node.processItems ?? []) : []),
    [active_streaming_node],
  );

  const keep_summary_bar = process_settings.keepSummaryBarAfterRoundEnd;
  const summary_queue = useSummaryQueue(active_round_id, active_round_items, is_round_active, {
    minShowMs: process_settings.minSummaryShowMs,
    hideImmediatelyOnRoundEnd: keep_summary_bar
      ? true
      : process_settings.hideSummaryImmediatelyOnRoundEnd,
  });

  // 保留上一条摘要快照直至 0.3s 淡出完成，避免轮次结束时立即卸载丢失退场动画。
  const [rendered_summary, setRenderedSummary] = useState<{
    roundId: string;
    current: SummaryItem;
    previous: SummaryItem | null;
    transitionKey: number;
    isVisible: boolean;
  } | null>(null);

  const is_summary_live = Boolean(
    summary_queue.visible && summary_queue.current && active_round_id,
  );

  useEffect(() => {
    if (summary_queue.visible && summary_queue.current && active_round_id) {
      const next_current = summary_queue.current;
      const next_previous = summary_queue.previous;
      const next_key = summary_queue.transitionKey;
      setRenderedSummary((prev) => {
        if (
          prev &&
          prev.roundId === active_round_id &&
          prev.current === next_current &&
          prev.previous === next_previous &&
          prev.transitionKey === next_key &&
          prev.isVisible
        ) {
          return prev;
        }
        return {
          roundId: active_round_id,
          current: next_current,
          previous: next_previous,
          transitionKey: next_key,
          isVisible: true,
        };
      });
      return;
    }

    setRenderedSummary((prev) => {
      if (!prev) {
        return null;
      }
      // 常驻模式下轮次结束直接无缝切换为静态最终摘要行，不做淡出再闪入。
      if (keep_summary_bar) {
        return null;
      }
      // 切换会话或分支时直接清理，不残留旧会话摘要行。
      const still_in_active_path = active_path.some((node) => node.id === prev.roundId);
      if (!still_in_active_path) {
        return null;
      }
      if (!prev.isVisible) {
        return prev;
      }
      return { ...prev, isVisible: false };
    });
  }, [
    summary_queue.visible,
    summary_queue.current,
    summary_queue.previous,
    summary_queue.transitionKey,
    active_round_id,
    active_path,
    keep_summary_bar,
  ]);

  const last_node = active_path[active_path.length - 1];
  const last_blocks_fingerprint = useMemo(() => {
    if (!last_node) {
      return 0;
    }
    const block_chars = (last_node.blocks ?? []).reduce(
      (sum, block) => sum + (block.kind === "text" ? block.content.length : block.itemIds.length * 10),
      0,
    );
    return last_node.content.length + block_chars + (is_summary_live ? 1 : 0);
  }, [last_node, is_summary_live]);

  const container_ref = useRef<HTMLDivElement | null>(null);
  const content_ref = useRef<HTMLDivElement | null>(null);
  const smooth_scroll_ref = useRef<SmoothScrollHandle | null>(null);
  const is_smooth_scrolling_ref = useRef(false);
  const is_near_bottom_ref = useRef(true);
  const previous_active_id_ref = useRef<string | null>(null);
  const previous_pending_approval_id_ref = useRef<string | null>(null);

  const is_initial_loading = is_loading && active_path.length === 0;
  const scroll_bottom = useScrollToBottom({
    scroll_ref: container_ref,
    content_ref,
    enabled: !is_initial_loading && active_path.length > 0,
    is_suppressed_ref: is_smooth_scrolling_ref,
    on_scroll_start: () => {
      is_near_bottom_ref.current = true;
    },
  });

  useLayoutEffect(() => {
    const container = container_ref.current;
    if (!container) {
      return;
    }
    const is_active_changed = previous_active_id_ref.current !== active_node_id;
    previous_active_id_ref.current = active_node_id;
    if (is_active_changed) {
      smooth_scroll_ref.current?.cancel();
      smooth_scroll_ref.current = null;
      is_smooth_scrolling_ref.current = false;
      // 发送消息后的贴底：与消息飞行同步平滑滚动 1s，而不是瞬间跳到底部；
      // 切换会话/分支等其它 active 变化仍直接落底。
      const flight = get_message_flight_snapshot();
      const last_user = [...active_path].reverse().find((node) => node.role === "user");
      const is_send_scroll = Boolean(
        flight && last_user && flight.target_node_id === last_user.id,
      );
      if (is_send_scroll) {
        is_smooth_scrolling_ref.current = true;
        smooth_scroll_ref.current = animate_scroll_to_bottom(container, {
          on_finish: () => {
            smooth_scroll_ref.current = null;
            is_smooth_scrolling_ref.current = false;
            scroll_bottom.sync();
          },
          on_cancel: () => {
            smooth_scroll_ref.current = null;
            is_smooth_scrolling_ref.current = false;
            scroll_bottom.sync();
          },
        });
      } else {
        container.scrollTop = container.scrollHeight;
      }
      is_near_bottom_ref.current = true;
      scroll_bottom.sync();
      return;
    }
    if (
      is_near_bottom_ref.current &&
      !scroll_bottom.is_auto_scrolling_ref.current &&
      !is_smooth_scrolling_ref.current
    ) {
      container.scrollTop = container.scrollHeight;
      is_near_bottom_ref.current = true;
    }
    scroll_bottom.sync();
  }, [active_node_id, active_path.length, last_blocks_fingerprint, scroll_bottom.sync]);

  // 用户滚轮/触摸打断平滑贴底：立即交还滚动控制。
  useEffect(() => {
    const container = container_ref.current;
    if (!container) {
      return;
    }
    const interrupt = (): void => {
      if (smooth_scroll_ref.current) {
        smooth_scroll_ref.current.cancel();
      }
    };
    container.addEventListener("wheel", interrupt, { passive: true });
    container.addEventListener("touchstart", interrupt, { passive: true });
    return () => {
      container.removeEventListener("wheel", interrupt);
      container.removeEventListener("touchstart", interrupt);
    };
  }, []);

  useEffect(
    () => () => {
      smooth_scroll_ref.current?.cancel();
      smooth_scroll_ref.current = null;
      is_smooth_scrolling_ref.current = false;
    },
    [],
  );

  const pending_approval_id = pending_approval?.toolCallId ?? null;

  // 单例列宽广播存储：整个消息列表只挂 1 个 ResizeObserver，缩放窗口不触发 React 重渲染。
  const column_width_ref = useRef(0);
  const column_listeners_ref = useRef(new Set<(width: number) => void>());
  const column_store = useMemo<ChatColumnWidthStore>(
    () => ({
      getWidth: () => column_width_ref.current,
      subscribe: (listener) => {
        column_listeners_ref.current.add(listener);
        return () => {
          column_listeners_ref.current.delete(listener);
        };
      },
    }),
    [],
  );

  // 气泡高度在 0.3s 内平滑增长时，合并到同一 rAF 跟随 scrollHeight，同时广播列表列宽变化。
  useEffect(() => {
    const container = container_ref.current;
    const content = content_ref.current;
    if (!container || !content || typeof ResizeObserver === "undefined") {
      return;
    }
    let last_scroll_height = container.scrollHeight;
    let scroll_raf: number | null = null;

    function resolveColumnWidth(inline_size: number): number {
      const clamped = Math.max(0, Math.floor(inline_size));
      const is_md =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(min-width: 768px)").matches;
      return is_md ? Math.min(clamped, 680) : clamped;
    }

    const observer = new ResizeObserver((entries) => {
      const inline_size = entries[0]?.contentBoxSize?.[0]?.inlineSize;
      if (typeof inline_size === "number") {
        const next_col_width = resolveColumnWidth(inline_size);
        if (next_col_width > 0 && Math.abs(next_col_width - column_width_ref.current) >= 0.5) {
          column_width_ref.current = next_col_width;
          column_listeners_ref.current.forEach((listener) => listener(next_col_width));
        }
      }
      if (
        !pending_approval_id &&
        is_near_bottom_ref.current &&
        !scroll_bottom.is_auto_scrolling_ref.current &&
        !is_smooth_scrolling_ref.current &&
        scroll_raf === null
      ) {
        scroll_raf = window.requestAnimationFrame(() => {
          scroll_raf = null;
          const next_scroll_height = container.scrollHeight;
          if (
            is_near_bottom_ref.current &&
            !scroll_bottom.is_auto_scrolling_ref.current &&
            !is_smooth_scrolling_ref.current &&
            next_scroll_height > last_scroll_height
          ) {
            container.scrollTop = next_scroll_height;
          }
          last_scroll_height = next_scroll_height;
        });
      }
    });
    observer.observe(content);
    return () => {
      if (scroll_raf !== null) {
        window.cancelAnimationFrame(scroll_raf);
      }
      observer.disconnect();
    };
  }, [pending_approval_id]);

  useLayoutEffect(() => {
    const container = container_ref.current;
    if (!container) {
      return;
    }
    const is_new_approval =
      pending_approval_id !== null &&
      previous_pending_approval_id_ref.current !== pending_approval_id;
    previous_pending_approval_id_ref.current = pending_approval_id;
    if (!is_new_approval) {
      return;
    }

    const scroll_to_card = (): void => {
      const card = container.querySelector<HTMLElement>(
        `[data-tool-call-id="${pending_approval_id}"]`,
      );
      if (!card) {
        container.scrollTop = container.scrollHeight;
        return;
      }
      card.scrollIntoView({ block: "nearest" });
      const card_rect = card.getBoundingClientRect();
      const container_rect = container.getBoundingClientRect();
      if (card_rect.bottom > container_rect.bottom) {
        card.scrollIntoView({ block: "end" });
      }
    };

    scroll_to_card();
    const frame = window.requestAnimationFrame(scroll_to_card);
    is_near_bottom_ref.current = true;

    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => scroll_to_card());
    observer?.observe(container);
    return () => {
      window.cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [pending_approval_id]);

  function handleScroll(): void {
    const container = container_ref.current;
    if (!container) {
      return;
    }
    if (scroll_bottom.is_auto_scrolling_ref.current) {
      return;
    }
    if (is_smooth_scrolling_ref.current) {
      is_near_bottom_ref.current = true;
      return;
    }
    const distance =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    is_near_bottom_ref.current = distance < NEAR_BOTTOM_THRESHOLD_PX;
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <ElasticScrollView
        scroll_ref={container_ref}
        onScroll={handleScroll}
        data-page-content=""
        className="min-h-0 flex-1"
      >
      <ChatColumnWidthProvider store={column_store}>
        <div
          ref={content_ref}
          className={
            top_offset
              ? "mx-auto flex w-full max-w-[780px] flex-col gap-5 px-3 pb-[calc(var(--chat-composer-clearance,84px)+12px)] pt-[calc(16px+var(--page-header-offset))] md:px-6 md:pb-[calc(var(--chat-composer-clearance,96px)+24px)] md:pt-[calc(24px+var(--page-header-offset))]"
              : "mx-auto flex w-full max-w-[780px] flex-col gap-5 px-3 pb-[calc(var(--chat-composer-clearance,84px)+12px)] pt-4 md:px-6 md:pb-[calc(var(--chat-composer-clearance,96px)+24px)] md:pt-6"
          }
        >
        {is_initial_loading ? (
          <MessageSkeleton />
        ) : active_path.length === 0 ? (
          <EmptyState
            className="py-20"
            icon={<MessageSquare size={22} />}
            title="开始新的对话"
            description="输入第一条消息。之后可以编辑任意消息、重新生成回复，或切换不同分支。"
          />
        ) : (
          <>
            {active_path.map((node) => {
              const active_summary_for_node =
                rendered_summary && rendered_summary.roundId === node.id
                  ? rendered_summary
                  : null;
              const is_round_pending =
                node.role === "assistant" &&
                (node.status === "streaming" ||
                  (is_generating && node.id === active_round_id) ||
                  active_summary_for_node !== null);
              const summary_bar_slot = active_summary_for_node ? (
                <SummaryBar
                  key={active_summary_for_node.roundId}
                  current={active_summary_for_node.current}
                  previous={active_summary_for_node.previous}
                  transition_key={active_summary_for_node.transitionKey}
                  visible={active_summary_for_node.isVisible}
                  on_exit_complete={() =>
                    setRenderedSummary((prev) =>
                      prev &&
                      prev.roundId === active_summary_for_node.roundId &&
                      !prev.isVisible
                        ? null
                        : prev,
                    )
                  }
                  on_open_drawer={() => setDrawerRoundId(active_summary_for_node.roundId)}
                />
              ) : null;
              const final_summary_for_node =
                keep_summary_bar &&
                node.role === "assistant" &&
                !is_round_pending &&
                !active_summary_for_node
                  ? resolveFinalSummaryItem(node)
                  : null;
              const persistent_summary_bar = final_summary_for_node ? (
                <SummaryBar
                  key={`done-${node.id}`}
                  current={final_summary_for_node}
                  previous={null}
                  transition_key={0}
                  visible
                  is_completed
                  on_open_drawer={() => setDrawerRoundId(node.id)}
                />
              ) : null;
              return (
                <MessageItem
                  key={node.id}
                  node={node}
                  is_generating={is_generating}
                  is_round_pending={is_round_pending}
                  summary_bar_slot={summary_bar_slot}
                  persistent_summary_bar={persistent_summary_bar}
                  model_selection={model_selection}
                  pending_approval={pending_approval}
                  on_resolve_approval={resolveToolApproval}
                  open_actions_node_id={open_actions_node_id}
                  on_actions_open_change={setOpenActionsNodeId}
                  conversation_id={conversation_id}
                  on_view_process={
                    node.role === "assistant" ? () => setDrawerRoundId(node.id) : undefined
                  }
                  on_retry={
                    node.role === "assistant" && node.status === "error"
                      ? () =>
                          void regenerateMessage(node.id, {
                            modelConfigId: model_selection.config_id,
                            model: model_selection.model,
                            reasoningEffort: model_selection.reasoning_effort,
                          })
                      : undefined
                  }
                />
              );
            })}
          </>
        )}
      </div>
      </ChatColumnWidthProvider>

      <ProcessDrawer
        open={drawer_round_id !== null}
        rounds={process_rounds}
        active_round_id={drawer_round_id}
        on_select_round={setDrawerRoundId}
        on_close={() => setDrawerRoundId(null)}
      />
      </ElasticScrollView>

      <ScrollToBottomButton
        visible={scroll_bottom.is_visible}
        on_click={scroll_bottom.scroll_to_bottom}
      />
    </div>
  );
}

function MessageSkeleton() {
  return (
    <div className="flex flex-col gap-5" aria-label="正在加载会话" role="status">
      <div className="flex justify-end">
        <Skeleton className="h-11 w-2/5 rounded-[22px]" />
      </div>
      <div className="flex flex-col gap-2 rounded-card bg-surface p-4 shadow-card">
        <Skeleton className="h-4 w-4/5" delay_ms={80} />
        <Skeleton className="h-4 w-3/5" delay_ms={160} />
        <Skeleton className="h-4 w-2/5" delay_ms={240} />
      </div>
      <div className="flex justify-end">
        <Skeleton className="h-11 w-1/3 rounded-[22px]" delay_ms={320} />
      </div>
    </div>
  );
}
