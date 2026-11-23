import { useLayoutEffect, useMemo, useRef } from "react";
import { MessageSquare } from "lucide-react";
import { useChatStore, selectActivePath } from "@/stores/chat_store";
import { EmptyState } from "@/shared/ui/empty_state";
import { MessageItem } from "./message_item";
import type { ChatModelSelection } from "./model_selector";

export interface MessageListProps {
  model_selection: ChatModelSelection;
}

const NEAR_BOTTOM_THRESHOLD_PX = 96;

/** 仅渲染活跃分支：活跃节点回溯到根。 */
export function MessageList({ model_selection }: MessageListProps) {
  const nodes = useChatStore((state) => state.nodes);
  const active_node_id = useChatStore((state) => state.active_node_id);
  const is_loading = useChatStore((state) => state.is_loading);
  const is_generating = useChatStore((state) => state.is_generating);
  const pending_approval = useChatStore((state) => state.pending_approval);
  const resolveToolApproval = useChatStore((state) => state.resolveToolApproval);

  const active_path = useMemo(
    () => selectActivePath({ nodes, active_node_id }),
    [nodes, active_node_id],
  );
  const last_content_length = active_path[active_path.length - 1]?.content.length ?? 0;

  const container_ref = useRef<HTMLDivElement | null>(null);
  const is_near_bottom_ref = useRef(true);
  const previous_active_id_ref = useRef<string | null>(null);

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
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
    >
      <div className="mx-auto flex w-full max-w-[780px] flex-col gap-6 px-3 py-6 md:px-6 md:py-8">
        {is_initial_loading ? (
          <MessageSkeleton />
        ) : active_path.length === 0 ? (
          <EmptyState
            className="py-20"
            icon={<MessageSquare size={20} />}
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
            />
          ))
        )}
      </div>
    </div>
  );
}

function MessageSkeleton() {
  return (
    <div className="flex flex-col gap-6" aria-label="正在加载会话" role="status">
      <div className="flex justify-end">
        <div className="h-10 w-2/5 animate-pulse rounded-2xl bg-canvas" />
      </div>
      <div className="flex gap-2.5">
        <div className="size-6 shrink-0 animate-pulse rounded-full bg-canvas" />
        <div className="flex flex-1 flex-col gap-2">
          <div className="h-4 w-4/5 animate-pulse rounded bg-canvas" />
          <div className="h-4 w-3/5 animate-pulse rounded bg-canvas" />
          <div className="h-4 w-2/5 animate-pulse rounded bg-canvas" />
        </div>
      </div>
      <div className="flex justify-end">
        <div className="h-10 w-1/3 animate-pulse rounded-2xl bg-canvas" />
      </div>
    </div>
  );
}
