import { useMemo } from "react";
import type {
  ConversationNode,
  ToolApprovalDecision,
  ToolApprovalRequest,
} from "@/types/domain";
import { useChatStore } from "@/stores/chat_store";
import { MessageItem } from "@/features/chat/message_item";
import type { ChatModelSelection } from "@/features/chat/model_selector";
import { SummaryBar } from "@/features/chat/summary_bar";
import { resolveNodeProcessItems } from "@/features/chat/summary_icons";
import { useSummaryQueue } from "@/features/chat/summary_queue";
import { formatClock } from "@/shared/lib/format_datetime";

/** 与上一条消息间隔达到连续性阈值时，放在用户 prompt 前的分段标签。 */
export interface HistorySegmentLabel {
  timestamp: number;
  title: string;
  /** 跨日时仅当日最早一条标签展示日期；其他情况为空。 */
  date_label?: string | null;
}

export interface HistoryItemDescriptor {
  key: string;
  conversation_id: string;
  round_title: string;
  /** 仅非连续用户消息携带；在气泡上方渲染居中的时间 + 话题名称。 */
  segment_label?: HistorySegmentLabel | null;
  /** 下一条同会话连续用户消息紧随其后时，使用 6px 紧凑底部间距（对齐批量转正气泡）。 */
  compact_bottom?: boolean;
  node: ConversationNode;
  round_nodes: ConversationNode[];
  is_generating: boolean;
  model_selection: ChatModelSelection;
  pending_approval: ToolApprovalRequest | null;
  on_resolve_approval: (decision: ToolApprovalDecision) => Promise<boolean>;
  nodes?: ConversationNode[];
  on_edit?: (node_id: string, content: string) => Promise<boolean>;
  on_delete?: (node_id: string) => Promise<boolean>;
  on_regenerate?: (
    assistant_node_id: string,
    model_selection: ChatModelSelection,
  ) => Promise<void> | void;
  on_activate?: (node_id: string) => Promise<boolean> | void;
  on_retry?: () => void;
  on_view_process?: () => void;
}

/** 非连续消息的分段标签：主题在上、时间在下，灰色小字居中。 */
function HistorySegmentDivider({ timestamp, title, date_label }: HistorySegmentLabel) {
  const clock = formatClock(timestamp);
  const time = date_label ? `${date_label} ${clock}` : clock;
  return (
    <div
      role="separator"
      aria-label={`${title}，${time}`}
      className="mb-5 mt-3 flex w-full justify-center px-2"
    >
      <div
        className="flex min-w-0 max-w-full flex-col items-center text-[12px] leading-5 text-muted"
        title={`${title} · ${time}`}
      >
        <span className="min-w-0 max-w-full truncate">{title}</span>
        <time dateTime={new Date(timestamp).toISOString()} className="shrink-0 tabular-nums">
          {time}
        </time>
      </div>
    </div>
  );
}

/** 历史消息适配层：复用 MessageItem、SummaryBar 与普通消息列表一致的完整交互。 */
export function HistoryRoundItem({
  node,
  segment_label = null,
  is_generating,
  model_selection,
  pending_approval,
  on_resolve_approval,
  nodes,
  on_edit,
  on_delete,
  on_regenerate,
  on_activate,
  on_retry,
  on_view_process,
  open_actions_node_id,
  on_actions_open_change,
  conversation_id,
}: {
  node: ConversationNode;
  conversation_id: string;
  segment_label?: HistorySegmentLabel | null;
  is_generating: boolean;
  model_selection: ChatModelSelection;
  pending_approval: ToolApprovalRequest | null;
  on_resolve_approval: (decision: ToolApprovalDecision) => Promise<boolean>;
  nodes?: ConversationNode[];
  on_edit?: (node_id: string, content: string) => Promise<boolean>;
  on_delete?: (node_id: string) => Promise<boolean>;
  on_regenerate?: (
    assistant_node_id: string,
    model_selection: ChatModelSelection,
  ) => Promise<void> | void;
  on_activate?: (node_id: string) => Promise<boolean> | void;
  on_retry?: () => void;
  on_view_process?: () => void;
  open_actions_node_id: string | null;
  on_actions_open_change: (node_id: string | null) => void;
}) {
  const process_settings = useChatStore((state) => state.process_settings);
  const is_assistant = node.role === "assistant";
  const is_streaming = is_assistant && node.status === "streaming";
  const is_active = is_streaming && is_generating;
  const keep_summary_bar = process_settings.keepSummaryBarAfterRoundEnd;
  const process_items = useMemo(
    () => (is_assistant ? (node.processItems ?? []) : []),
    [is_assistant, node.processItems],
  );
  const summary_queue = useSummaryQueue(
    is_assistant ? node.id : null,
    process_items,
    is_active,
    {
      minShowMs: process_settings.minSummaryShowMs,
      hideImmediatelyOnRoundEnd: keep_summary_bar
        ? true
        : process_settings.hideSummaryImmediatelyOnRoundEnd,
    },
  );

  const summary_bar_slot =
    summary_queue.visible && summary_queue.current ? (
      <SummaryBar
        key={node.id}
        current={summary_queue.current}
        previous={summary_queue.previous}
        transition_key={summary_queue.transitionKey}
        visible={summary_queue.visible}
        on_open_drawer={() => on_view_process?.()}
      />
    ) : null;

  const final_summary =
    keep_summary_bar && is_assistant && !is_active && !summary_bar_slot
      ? resolveNodeProcessItems(node).slice(-1)[0] ?? null
      : null;

  const persistent_summary_bar = final_summary ? (
    <SummaryBar
      key={`done-${node.id}`}
      current={final_summary}
      previous={null}
      transition_key={0}
      visible
      is_completed
      on_open_drawer={() => on_view_process?.()}
    />
  ) : null;

  return (
    <>
      {segment_label ? (
        <HistorySegmentDivider
          timestamp={segment_label.timestamp}
          title={segment_label.title}
          date_label={segment_label.date_label}
        />
      ) : null}
      <MessageItem
        node={node}
        is_generating={is_generating}
        is_round_pending={is_active}
        steered={Boolean(node.steered)}
        summary_bar_slot={summary_bar_slot}
        persistent_summary_bar={persistent_summary_bar}
        model_selection={model_selection}
        pending_approval={pending_approval}
        on_resolve_approval={on_resolve_approval}
        on_retry={on_retry}
        on_view_process={on_view_process}
        open_actions_node_id={open_actions_node_id}
        on_actions_open_change={on_actions_open_change}
        conversation_id={conversation_id}
        nodes={nodes}
        on_edit={on_edit}
        on_delete={on_delete}
        on_regenerate={on_regenerate}
        on_activate={on_activate}
      />
    </>
  );
}
