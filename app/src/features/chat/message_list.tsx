import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { MessageSquare } from "lucide-react";
import { useChatStore, selectActivePath } from "@/stores/chat_store";
import { EmptyState, Skeleton } from "@/ui/primitives/feedback";
import { MessageItem } from "./message_item";
import type { ChatModelSelection } from "./model_selector";

export interface MessageListProps {
  model_selection: ChatModelSelection;
}

const NEAR_BOTTOM_THRESHOLD_PX = 96;

/**
 * 仅渲染活跃分支：活跃节点回溯到根。
 *
 * **消息列表不做任何 layout / FLIP 动画**：流式期间内容高度持续变化，
 * 会和 `scrollHeight` 贴底抢时序，表现为「已经在输出、页面却看着没动」。
 */
export function MessageList({ model_selection }: MessageListProps) {
  const nodes = useChatStore((state) => state.nodes);
  const active_node_id = useChatStore((state) => state.active_node_id);
  const is_loading = useChatStore((state) => state.is_loading);
  const is_generating = useChatStore((state) => state.is_generating);
  const pending_approval = useChatStore((state) => state.pending_approval);
  const resolveToolApproval = useChatStore((state) => state.resolveToolApproval);
  const regenerateMessage = useChatStore((state) => state.regenerateMessage);

  // 消息「…」菜单的单一打开来源：同一时刻只允许一条消息的菜单展开。
  const [open_actions_node_id, setOpenActionsNodeId] = useState<string | null>(null);

  const active_path = useMemo(
    () => selectActivePath({ nodes, active_node_id }),
    [nodes, active_node_id],
  );
  const last_content_length = active_path[active_path.length - 1]?.content.length ?? 0;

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
  }, [active_node_id, active_path.length, last_content_length]);

  const pending_approval_id = pending_approval?.toolCallId ?? null;

  // 新审批出现时把「整张审批卡」滚进视野。
  //
  // 只把 scrollTop 拉到底在窄屏不够：输入框会占据底部高度，卡片底部按钮
  // 可能被压在输入区后面（实测 390×844 时「允许本次」点不到）。
  // 这里直接定位卡片元素，并在下一帧与容器尺寸变化时各校正一次。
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
        // 卡片尚未挂载时退回原始行为，至少把最新内容带到视口内。
        container.scrollTop = container.scrollHeight;
        return;
      }
      card.scrollIntoView({ block: "nearest" });
      // block:"nearest" 不保证整张卡可见；卡片高于可视区时对齐顶部更实用。
      const card_rect = card.getBoundingClientRect();
      const container_rect = container.getBoundingClientRect();
      if (card_rect.bottom > container_rect.bottom) {
        card.scrollIntoView({ block: "end" });
      }
    };

    scroll_to_card();
    const frame = window.requestAnimationFrame(scroll_to_card);
    is_near_bottom_ref.current = true;

    // 多行输入会让输入区变高、消息区变矮，此时需要重新校正一次。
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
      // 换页动效只作用于这一块：标题区与底部输入区原地不动。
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
          active_path.map((node) => (
            <MessageItem
              key={node.id}
              node={node}
              is_generating={is_generating}
              model_selection={model_selection}
              pending_approval={pending_approval}
              on_resolve_approval={resolveToolApproval}
              open_actions_node_id={open_actions_node_id}
              on_actions_open_change={setOpenActionsNodeId}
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
          ))
        )}
      </div>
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
