import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { MessageSquare } from "lucide-react";
import { useChatStore, selectActivePath } from "@/stores/chat_store";
import { EmptyState, Skeleton } from "@/ui/primitives/feedback";
import { MessageItem } from "./message_item";
import type { ChatModelSelection } from "./model_selector";
import { ProcessDrawer, type ProcessRoundArchive } from "./process_drawer";
import { SummaryBar } from "./summary_bar";
import { resolveNodeProcessItems } from "./summary_icons";
import { useSummaryQueue } from "./summary_queue";

export interface MessageListProps {
  model_selection: ChatModelSelection;
}

const NEAR_BOTTOM_THRESHOLD_PX = 96;

/**
 * 仅渲染活跃分支：活跃节点回溯到根。
 *
 * - 主对话流只展示用户消息、AI 正文气泡（单轮可多个）、功能卡片以及本轮处理期间的常驻行为摘要行；
 * - 点击常驻摘要行或消息菜单「查看过程」打开只读过程抽屉，不在主对话流重绘高度展开过程；
 * - 消息列表不做任何 layout / FLIP 动画，避免和 `scrollHeight` 贴底抢时序。
 */
export function MessageList({ model_selection }: MessageListProps) {
  const nodes = useChatStore((state) => state.nodes);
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

  const summary_queue = useSummaryQueue(active_round_id, active_round_items, is_round_active, {
    minShowMs: process_settings.minSummaryShowMs,
    hideImmediatelyOnRoundEnd: process_settings.hideSummaryImmediatelyOnRoundEnd,
  });

  const last_node = active_path[active_path.length - 1];
  const last_blocks_fingerprint = useMemo(() => {
    if (!last_node) {
      return 0;
    }
    const block_chars = (last_node.blocks ?? []).reduce(
      (sum, block) => sum + (block.kind === "text" ? block.content.length : block.itemIds.length * 10),
      0,
    );
    return last_node.content.length + block_chars + (summary_queue.visible ? 1 : 0);
  }, [last_node, summary_queue.visible]);

  const container_ref = useRef<HTMLDivElement | null>(null);
  const is_near_bottom_ref = useRef(true);
  const previous_active_id_ref = useRef<string | null>(null);
  const previous_pending_approval_id_ref = useRef<string | null>(null);

  useLayoutEffect(() => {
    const container = container_ref.current;
    if (!container) {
      return;
    }
    const is_active_changed = previous_active_id_ref.current !== active_node_id;
    previous_active_id_ref.current = active_node_id;
    if (is_active_changed || is_near_bottom_ref.current) {
      container.scrollTop = container.scrollHeight;
      is_near_bottom_ref.current = true;
    }
  }, [active_node_id, active_path.length, last_blocks_fingerprint]);

  const pending_approval_id = pending_approval?.toolCallId ?? null;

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
    const distance =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    is_near_bottom_ref.current = distance < NEAR_BOTTOM_THRESHOLD_PX;
  }

  const is_initial_loading = is_loading && active_path.length === 0;

  return (
    <div
      ref={container_ref}
      onScroll={handleScroll}
      data-page-content=""
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
    >
      <div className="mx-auto flex w-full max-w-[780px] flex-col gap-5 px-3 pb-6 pt-4 md:px-6 md:pb-8 md:pt-6">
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
            {active_path.map((node) => (
              <MessageItem
                key={node.id}
                node={node}
                is_generating={is_generating}
                model_selection={model_selection}
                pending_approval={pending_approval}
                on_resolve_approval={resolveToolApproval}
                open_actions_node_id={open_actions_node_id}
                on_actions_open_change={setOpenActionsNodeId}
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
            ))}

            {/* 本轮处理期间的全局常驻行为摘要行：与单个正文气泡解耦，本轮结束后隐藏。 */}
            {summary_queue.visible && summary_queue.current && active_round_id ? (
              <SummaryBar
                current={summary_queue.current}
                previous={summary_queue.previous}
                transition_key={summary_queue.transitionKey}
                on_open_drawer={() => setDrawerRoundId(active_round_id)}
              />
            ) : null}
          </>
        )}
      </div>

      <ProcessDrawer
        open={drawer_round_id !== null}
        rounds={process_rounds}
        active_round_id={drawer_round_id}
        on_select_round={setDrawerRoundId}
        on_close={() => setDrawerRoundId(null)}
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
