import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AlertCircle, Loader2, MessageSquare } from "lucide-react";
import type {
  ConversationNode,
  ConversationSnapshot,
  HistoryRound,
  ToolApprovalDecision,
  ToolApprovalRequest,
  ToolCallView,
} from "@/types/domain";
import {
  activateNode as activateNodeApi,
  deleteNode as deleteNodeApi,
  editNode as editNodeApi,
} from "@/api/conversation_api";
import {
  regenerateMessage as regenerateMessageApi,
  resolveToolApproval as resolveToolApprovalApi,
} from "@/api/chat_api";
import { buildActivePath } from "@/shared/lib/branch";
import { generateId } from "@/shared/lib/id";
import { Button } from "@/ui/primitives/button";
import { EmptyState } from "@/ui/primitives/feedback";
import {
  ElasticScrollView,
  type LayerCommitDetail,
} from "@/ui/primitives/elastic_scroll";
import {
  ChatColumnWidthProvider,
  type ChatColumnWidthStore,
} from "@/features/chat/animated_bubble";
import { useChatStore, type QueuedChatMessage } from "@/stores/chat_store";
import { useModelConfigStore } from "@/stores/model_config_store";
import { useSessionStore } from "@/stores/session_store";
import { useAppStore, readErrorMessage } from "@/stores/app_store";
import { resolveNewSessionModelSelection } from "@/shared/lib/new_session_model_preference";
import { TOPIC_CONTINUITY_GAP_MS } from "@/shared/lib/topic_continuity";
import { PendingQueueList } from "@/features/chat/pending_queue_list";
import {
  ProcessDrawer,
  type ProcessRoundArchive,
} from "@/features/chat/process_drawer";
import {
  ScrollToBottomButton,
  useScrollToBottom,
} from "@/features/chat/scroll_to_bottom_button";
import type { ChatModelSelection } from "@/features/chat/model_selector";
import { resolveNodeProcessItems } from "@/features/chat/summary_icons";
import {
  compareHistoryRounds,
  useHistoryStore,
} from "./history_store";
import {
  HistoryRoundItem,
  type HistoryItemDescriptor,
} from "./history_round_item";
import { HistoryVirtualList } from "./history_virtual_list";
import { useProactiveLayerStore } from "@/features/home/proactive_layer_store";
import { exit_history_layer } from "@/features/home/proactive_layer_nav";

const EMPTY_MODEL_SELECTION: ChatModelSelection = {
  config_id: null,
  model: null,
  reasoning_effort: null,
};
const EMPTY_QUEUE: readonly QueuedChatMessage[] = [];

/** 相邻用户 prompt 间隔达到 20 分钟即视为非连续对话，插入时间 + 话题分段标签。 */
/** 分段标签自身高度估算（mt-3 + 两行 20px 文本 + mb-5），仅用于虚拟列表未测量前占位。 */
const HISTORY_SEGMENT_LABEL_HEIGHT = 72;

/** 未测量项的估算高度（含行间距）。 */
function estimate_history_item_height(item: HistoryItemDescriptor): number {
  if (item.node.role === "user") {
    const base = item.compact_bottom ? 52 : 96;
    return item.segment_label ? base + HISTORY_SEGMENT_LABEL_HEIGHT : base;
  }
  return 196;
}

/** 快照快照中若存在待审批但节点工具轨迹尚未落盘，补一张占位审批卡（与 chat_store 同语义）。 */
function snapshotNodesWithPending(snapshot: ConversationSnapshot): ConversationNode[] {
  const pending = snapshot.pendingApproval;
  if (!pending) {
    return snapshot.nodes;
  }
  const already_present = snapshot.nodes.some((node) =>
    node.toolCalls.some((call) => call.id === pending.toolCallId),
  );
  if (already_present) {
    return snapshot.nodes;
  }
  const target =
    snapshot.nodes.find(
      (node) => node.id === snapshot.activeNodeId && node.role === "assistant",
    ) ??
    [...snapshot.nodes]
      .reverse()
      .find((node) => node.role === "assistant" && node.status === "streaming");
  if (!target) {
    return snapshot.nodes;
  }
  const pending_call: ToolCallView = {
    id: pending.toolCallId,
    serverId: pending.serverId,
    toolName: pending.toolName,
    modelName: "",
    argumentsJson: pending.argumentsJson,
    status: "awaiting_approval",
    resultPreview: null,
    errorMessage: null,
    approvalSummary: pending.summary ?? null,
    approvalRequestedAt: Date.now(),
    approvalResolvedAt: null,
    canAllowAlways: pending.canAllowAlways,
    startedAt: Date.now(),
    finishedAt: null,
  };
  return snapshot.nodes.map((node) =>
    node.id === target.id
      ? { ...node, toolCalls: [...node.toolCalls, pending_call] }
      : node,
  );
}

function buildLiveBoundRounds(
  conversation_id: string,
  nodes: ConversationNode[],
  active_node_id: string | null,
  title: string,
): HistoryRound[] {
  const path = buildActivePath(nodes, active_node_id);
  const rounds: HistoryRound[] = [];
  for (let index = 0; index < path.length; index += 1) {
    const user_node = path[index];
    if (user_node.role !== "user") {
      continue;
    }
    const round_nodes: ConversationNode[] = [user_node];
    for (let cursor = index + 1; cursor < path.length; cursor += 1) {
      if (path[cursor].role === "user") {
        break;
      }
      round_nodes.push(path[cursor]);
    }
    rounds.push({
      userNodeId: user_node.id,
      conversationId: conversation_id,
      title,
      sortAt: user_node.createdAt,
      nodes: round_nodes,
    });
  }
  return rounds;
}

/**
 * 全部历史层（/chat/history）：
 * - 所有非临时会话活跃分支轮次按用户消息时间升序排在时间线底部；
 * - 绑定会话叠加 chat_store 实时流式节点，其他会话操作/审批/后台生成走各自会话 API 并刷新；
 * - 顶栏标题联动由虚拟列表上报视口顶部第一条实际消息所属会话。
 */
export function HistoryPage() {
  const navigate = useNavigate();
  const pushToast = useAppStore((state) => state.pushToast);

  const rounds = useHistoryStore((state) => state.rounds);
  const snapshots = useHistoryStore((state) => state.snapshots);
  const has_more_older = useHistoryStore((state) => state.has_more_older);
  const is_loading_initial = useHistoryStore((state) => state.is_loading_initial);
  const is_loading_older = useHistoryStore((state) => state.is_loading_older);
  const error = useHistoryStore((state) => state.error);
  const bound_conversation_id = useHistoryStore((state) => state.bound_conversation_id);
  const scroll_to_bottom_nonce = useHistoryStore((state) => state.scroll_to_bottom_nonce);
  const load_initial = useHistoryStore((state) => state.load_initial);
  const load_older = useHistoryStore((state) => state.load_older);
  const report_history_top = useProactiveLayerStore((state) => state.report_history_top);
  const shell_model_selection = useProactiveLayerStore((state) => state.model_selection);

  const chat_conversation_id = useChatStore((state) => state.conversation_id);
  const chat_nodes = useChatStore((state) => state.nodes);
  const chat_active_node_id = useChatStore((state) => state.active_node_id);
  const chat_is_generating = useChatStore((state) => state.is_generating);
  const chat_pending_approval = useChatStore((state) => state.pending_approval);
  const active_generation_ids = useChatStore((state) => state.active_generation_ids);
  const queue_items = useChatStore((state) =>
    bound_conversation_id
      ? (state.queued_messages[bound_conversation_id] ?? EMPTY_QUEUE)
      : EMPTY_QUEUE,
  );
  const hidden_promoted_mask = useChatStore((state) => {
    if (!bound_conversation_id) {
      return "";
    }
    const items = state.queued_messages[bound_conversation_id] ?? EMPTY_QUEUE;
    if (items.length === 0) {
      return "";
    }
    let mask = "";
    for (const item of items) {
      if (item.promoted_node_id && state.node_index[item.promoted_node_id]) {
        mask += `${item.id},`;
      }
    }
    return mask;
  });
  const visible_queue = useMemo(() => {
    if (queue_items.length === 0 || !hidden_promoted_mask) {
      return queue_items;
    }
    const hidden = new Set(hidden_promoted_mask.split(","));
    return queue_items.filter((item) => !hidden.has(item.id));
  }, [queue_items, hidden_promoted_mask]);
  const queue_tail_fingerprint =
    visible_queue.length === 0
      ? ""
      : `${visible_queue.length}:${visible_queue[visible_queue.length - 1].id}:${
          visible_queue.every((item) => item.promoting) ? 1 : 0
        }`;

  const configs = useModelConfigStore((state) => state.configs);
  const effective_config_id = useModelConfigStore((state) => state.effective_config_id);
  const session_conversations = useSessionStore((state) => state.conversations);

  const [open_actions_node_id, setOpenActionsNodeId] = useState<string | null>(null);
  const [process_target, setProcessTarget] = useState<{
    assistant_node_id: string;
    round_nodes: ConversationNode[];
  } | null>(null);
  const scroll_ref = useRef<HTMLDivElement | null>(null);
  // 单例列宽广播存储：历史气泡与普通消息列表使用同一列宽规则（桌面封顶 680px）。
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
  const handle_column_width_change = useCallback((inline_size: number) => {
    const clamped = Math.max(0, Math.floor(inline_size));
    const is_md =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(min-width: 768px)").matches;
    const next_width = is_md ? Math.min(clamped, 680) : clamped;
    if (
      next_width > 0 &&
      Math.abs(next_width - column_width_ref.current) >= 0.5
    ) {
      column_width_ref.current = next_width;
      column_listeners_ref.current.forEach((listener) => listener(next_width));
    }
  }, []);

  useEffect(() => {
    report_history_top(null);
    void load_initial();
  }, [load_initial, report_history_top]);

  useEffect(() => {
    if (is_loading_initial || error || rounds.length === 0) {
      report_history_top(null);
    }
  }, [is_loading_initial, error, rounds.length, report_history_top]);

  // 其他会话后台生成结束 -> 刷新该会话轮次；绑定的会话由 chat_store 实时叠加。
  const previous_active_ids_ref = useRef<string[]>([]);
  useEffect(() => {
    const previous = previous_active_ids_ref.current;
    previous_active_ids_ref.current = active_generation_ids;
    for (const conversation_id of previous) {
      if (
        !active_generation_ids.includes(conversation_id) &&
        conversation_id !== bound_conversation_id
      ) {
        void useHistoryStore.getState().refresh_conversation(conversation_id);
      }
    }
  }, [active_generation_ids, bound_conversation_id]);

  // 历史页可见时轮询后台生成中的其他会话，更新流式轮次（不跨会话串数据）。
  useEffect(() => {
    const active_other_ids = active_generation_ids.filter(
      (conversation_id) => conversation_id !== bound_conversation_id,
    );
    if (active_other_ids.length === 0) {
      return;
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") {
        return;
      }
      for (const conversation_id of active_other_ids) {
        void useHistoryStore.getState().refresh_conversation(conversation_id);
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [active_generation_ids, bound_conversation_id]);

  // 前台恢复 / 回到历史页：补新条目并刷新其它生成中的会话。
  useEffect(() => {
    function handleVisibility(): void {
      if (document.visibilityState !== "visible") {
        return;
      }
      void useHistoryStore.getState().load_newer();
      const state = useChatStore.getState();
      for (const conversation_id of state.active_generation_ids) {
        if (conversation_id !== bound_conversation_id) {
          void useHistoryStore.getState().refresh_conversation(conversation_id);
        }
      }
    }
    document.addEventListener("visibilitychange", handleVisibility);
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  }, [bound_conversation_id]);

  const default_selection = useMemo<ChatModelSelection>(
    () =>
      shell_model_selection.config_id && shell_model_selection.model
        ? shell_model_selection
        : resolveNewSessionModelSelection(configs, effective_config_id) ??
          EMPTY_MODEL_SELECTION,
    [shell_model_selection, configs, effective_config_id],
  );

  const snapshot_nodes_map = useMemo(() => {
    const map = new Map<string, ConversationNode[]>();
    for (const [conversation_id, snapshot] of Object.entries(snapshots)) {
      map.set(conversation_id, snapshotNodesWithPending(snapshot));
    }
    return map;
  }, [snapshots]);

  const live_bound_title_id = bound_conversation_id;
  const live_bound_rounds = useMemo<HistoryRound[] | null>(() => {
    if (
      !live_bound_title_id ||
      chat_conversation_id !== live_bound_title_id ||
      chat_nodes.length === 0
    ) {
      return null;
    }
    const session_title = session_conversations.find(
      (item) => item.id === live_bound_title_id,
    )?.title;
    const chat_title = useChatStore.getState().conversation?.title;
    return buildLiveBoundRounds(
      live_bound_title_id,
      chat_nodes,
      chat_active_node_id,
      session_title ?? chat_title ?? "新会话",
    );
  }, [
    live_bound_title_id,
    chat_conversation_id,
    chat_nodes,
    chat_active_node_id,
    session_conversations,
  ]);

  const merged_rounds = useMemo<HistoryRound[]>(() => {
    if (!live_bound_title_id || !live_bound_rounds) {
      return rounds;
    }
    const others = rounds.filter(
      (round) => round.conversationId !== live_bound_title_id,
    );
    return [...others, ...live_bound_rounds].sort(compareHistoryRounds);
  }, [rounds, live_bound_title_id, live_bound_rounds]);

  async function refresh_session_list(): Promise<void> {
    void useSessionStore.getState().refresh();
  }

  async function edit_for_conversation(
    conversation_id: string,
    node_id: string,
    content: string,
  ): Promise<boolean> {
    try {
      await editNodeApi(conversation_id, node_id, content);
      await useHistoryStore.getState().refresh_conversation(conversation_id);
      void refresh_session_list();
      return true;
    } catch (cause) {
      pushToast(readErrorMessage(cause, "编辑消息失败"), "error");
      return false;
    }
  }

  async function delete_for_conversation(
    conversation_id: string,
    node_id: string,
  ): Promise<boolean> {
    try {
      await deleteNodeApi(conversation_id, node_id);
      await useHistoryStore.getState().refresh_conversation(conversation_id);
      void refresh_session_list();
      return true;
    } catch (cause) {
      pushToast(readErrorMessage(cause, "删除消息失败"), "error");
      return false;
    }
  }

  async function activate_for_conversation(
    conversation_id: string,
    node_id: string,
  ): Promise<boolean> {
    try {
      await activateNodeApi(conversation_id, node_id);
      await useHistoryStore.getState().refresh_conversation(conversation_id);
      void refresh_session_list();
      return true;
    } catch (cause) {
      pushToast(readErrorMessage(cause, "切换分支失败"), "error");
      return false;
    }
  }

  async function resolve_approval_for_conversation(
    conversation_id: string,
    fallback_pending: ToolApprovalRequest | null,
    decision: ToolApprovalDecision,
  ): Promise<boolean> {
    const pending =
      useHistoryStore.getState().snapshots[conversation_id]?.pendingApproval ??
      fallback_pending;
    if (!pending) {
      return false;
    }
    try {
      await resolveToolApprovalApi({
        requestId: pending.requestId,
        toolCallId: pending.toolCallId,
        decision,
      });
      await useHistoryStore.getState().refresh_conversation(conversation_id);
      return true;
    } catch (cause) {
      pushToast(readErrorMessage(cause, "提交审批失败"), "error");
      return false;
    }
  }

  async function regenerate_for_conversation(
    conversation_id: string,
    assistant_node_id: string,
    selection: ChatModelSelection,
  ): Promise<void> {
    const request_id = generateId();
    let last_refresh_at = 0;
    const refresh = (): void => {
      last_refresh_at = Date.now();
      void useHistoryStore.getState().refresh_conversation(conversation_id);
    };
    try {
      await regenerateMessageApi({
        conversationId: conversation_id,
        assistantNodeId: assistant_node_id,
        requestId: request_id,
        modelConfigId: selection.config_id,
        model: selection.model,
        reasoningEffort: selection.reasoning_effort,
        onEvent: (event) => {
          if (event.type === "started") {
            refresh();
            void useChatStore.getState().syncActiveGenerations();
          } else if (event.type === "done" || event.type === "error") {
            refresh();
          } else if (Date.now() - last_refresh_at >= 350) {
            refresh();
          }
        },
      });
    } catch (cause) {
      pushToast(readErrorMessage(cause, "重新生成失败"), "error");
    } finally {
      void useHistoryStore.getState().refresh_conversation(conversation_id);
      void refresh_session_list();
      void useChatStore.getState().syncActiveGenerations();
    }
  }

  const items = useMemo<HistoryItemDescriptor[]>(() => {
    const flat: HistoryItemDescriptor[] = [];
    const has_live_bound = Boolean(live_bound_title_id && live_bound_rounds);
    // 连续性的锚点用上一条用户 prompt 的时间：助手节点创建时间与所属 prompt 相同，
    // 且不会因编辑/重新生成而变化，能稳定表达「两句话间隔了多久」。
    let previous_user_prompt_at: number | null = null;
    for (const round of merged_rounds) {
      const conversation_id = round.conversationId;
      const is_bound_round =
        has_live_bound &&
        conversation_id === live_bound_title_id &&
        chat_conversation_id === conversation_id;
      const full_nodes = is_bound_round
        ? chat_nodes
        : snapshot_nodes_map.get(conversation_id);
      const pending_approval = is_bound_round
        ? chat_pending_approval
        : snapshots[conversation_id]?.pendingApproval ?? null;
      const is_generating = is_bound_round
        ? (chat_is_generating && chat_conversation_id === conversation_id) ||
          active_generation_ids.includes(conversation_id)
        : active_generation_ids.includes(conversation_id);
      const session_title = session_conversations.find(
        (item) => item.id === conversation_id,
      )?.title;
      const round_title = session_title ?? round.title;
      const full_node_map = new Map(
        (full_nodes ?? []).map((node) => [node.id, node]),
      );
      const round_nodes = round.nodes.map(
        (node) => full_node_map.get(node.id) ?? node,
      );

      for (const node of round_nodes) {
        const is_user = node.role === "user";
        const segment_label =
          is_user &&
          previous_user_prompt_at !== null &&
          node.createdAt - previous_user_prompt_at >= TOPIC_CONTINUITY_GAP_MS
            ? { timestamp: node.createdAt, title: round_title }
            : null;
        if (is_user) {
          previous_user_prompt_at = node.createdAt;
        }
        flat.push({
          key: node.id,
          conversation_id,
          round_title,
          segment_label,
          node,
          round_nodes,
          is_generating,
          model_selection: default_selection,
          pending_approval,
          on_resolve_approval: (decision) =>
            is_bound_round
              ? useChatStore.getState().resolveToolApproval(decision)
              : resolve_approval_for_conversation(
                  conversation_id,
                  pending_approval,
                  decision,
                ),
          nodes: full_nodes,
          on_edit: (node_id, content) =>
            is_bound_round
              ? useChatStore.getState().editNode(node_id, content)
              : edit_for_conversation(conversation_id, node_id, content),
          on_delete: (node_id) =>
            is_bound_round
              ? useChatStore.getState().deleteNode(node_id)
              : delete_for_conversation(conversation_id, node_id),
          on_activate: (node_id) =>
            is_bound_round
              ? useChatStore.getState().activateNode(node_id)
              : activate_for_conversation(conversation_id, node_id),
          on_regenerate: (assistant_node_id, selection) =>
            is_bound_round
              ? useChatStore.getState().regenerateMessage(assistant_node_id, {
                  modelConfigId: selection.config_id,
                  model: selection.model,
                  reasoningEffort: selection.reasoning_effort,
                })
              : regenerate_for_conversation(
                  conversation_id,
                  assistant_node_id,
                  selection,
                ),
          on_retry:
            node.role === "assistant" && node.status === "error"
              ? () => {
                  if (is_bound_round) {
                    void useChatStore.getState().regenerateMessage(node.id, {
                      modelConfigId: default_selection.config_id,
                      model: default_selection.model,
                      reasoningEffort: default_selection.reasoning_effort,
                    });
                  } else {
                    void regenerate_for_conversation(
                      conversation_id,
                      node.id,
                      default_selection,
                    );
                  }
                }
              : undefined,
          on_view_process:
            node.role === "assistant"
              ? () =>
                  setProcessTarget({
                    assistant_node_id: node.id,
                    round_nodes,
                  })
              : undefined,
        });
      }
    }

    // 分段标签的日期显示规则：
    // - 未跨年不显示年份；历史跨年（含往年记录）才带年份。
    // - 历史跨日时，每个自然日仅最早一条分段标签显示日期，其余只显示时刻。
    // - 跨月时保持显示月份（日期始终为「M月D日」）。
    // - 不跨日时不显示日期，只显示时刻。
    const user_timestamps = flat
      .filter((item) => item.node.role === "user")
      .map((item) => item.node.createdAt);
    const current_year = new Date().getFullYear();
    const show_year = user_timestamps.some(
      (timestamp) => new Date(timestamp).getFullYear() !== current_year,
    );
    const local_day_key = (timestamp: number): string => {
      const date = new Date(timestamp);
      return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
    };
    const crosses_day =
      new Set(user_timestamps.map((timestamp) => local_day_key(timestamp))).size > 1;
    const labeled_days = new Set<string>();
    for (const item of flat) {
      const label = item.segment_label;
      if (!label) {
        continue;
      }
      const day_key = local_day_key(label.timestamp);
      if (!crosses_day || labeled_days.has(day_key)) {
        label.date_label = null;
        continue;
      }
      labeled_days.add(day_key);
      const date = new Date(label.timestamp);
      const month = date.getMonth() + 1;
      const day = date.getDate();
      label.date_label = show_year
        ? `${date.getFullYear()}年${month}月${day}日`
        : `${month}月${day}日`;
    }
    for (let i = 0; i + 1 < flat.length; i += 1) {
      const current = flat[i];
      const next = flat[i + 1];
      if (
        current.node.role === "user" &&
        next.node.role === "user" &&
        current.conversation_id === next.conversation_id &&
        !next.segment_label
      ) {
        current.compact_bottom = true;
      }
    }
    return flat;
  }, [
    merged_rounds,
    live_bound_title_id,
    live_bound_rounds,
    snapshots,
    snapshot_nodes_map,
    chat_conversation_id,
    chat_nodes,
    chat_pending_approval,
    chat_is_generating,
    active_generation_ids,
    session_conversations,
    default_selection,
  ]);

  const process_rounds = useMemo<ProcessRoundArchive[]>(() => {
    if (!process_target) {
      return [];
    }
    const archives: ProcessRoundArchive[] = [];
    const user_prompt =
      process_target.round_nodes
        .find((node) => node.role === "user")
        ?.content.trim()
        .slice(0, 48) ?? "";
    let round_index = 0;
    for (const node of process_target.round_nodes) {
      if (node.role !== "assistant") {
        continue;
      }
      round_index += 1;
      archives.push({
        roundId: node.id,
        roundIndex: round_index,
        userPrompt: user_prompt,
        isStreaming: node.status === "streaming",
        items: resolveNodeProcessItems(node),
      });
    }
    return archives;
  }, [process_target]);

  const handle_top_item_change = useCallback(
    (item: HistoryItemDescriptor | null) => {
      if (!item) {
        report_history_top(null);
        return;
      }
      report_history_top(item.conversation_id, item.round_title);
    },
    [report_history_top],
  );

  const next_layer = useMemo(
    () => ({
      id: "home",
      hint: "松手回到主动服务",
      on_commit: (detail: LayerCommitDetail) =>
        exit_history_layer(navigate, {
          trigger: detail.trigger,
          offset_px: detail.offset_px,
          velocity_px_ms: detail.velocity_px_ms,
        }),
    }),
    [navigate],
  );

  const is_smooth_scrolling_ref = useRef(false);
  const scroll_bottom = useScrollToBottom({
    scroll_ref,
    enabled: !is_loading_initial && !error && (items.length > 0 || visible_queue.length > 0),
    is_suppressed_ref: is_smooth_scrolling_ref,
    on_reach_bottom: () => {
      useHistoryStore.getState().request_scroll_to_bottom();
    },
  });

  useEffect(() => {
    scroll_bottom.sync();
  }, [items.length, visible_queue.length, scroll_to_bottom_nonce, scroll_bottom.sync]);

  const content_top_padding = "pt-[calc(16px+var(--page-header-offset))]";
  const content_bottom_padding =
    "pb-[calc(var(--chat-composer-clearance,84px)+16px)]";

  return (
    <>
      <ElasticScrollView
        data-page-content=""
        scroll_ref={scroll_ref}
        className="min-h-0 flex-1"
        content_class_name="flex flex-col"
        style={{ overflowAnchor: "none" }}
        next_layer={next_layer}
      >
        {is_loading_initial ? (
          <div
            className={`flex min-h-full flex-1 flex-col items-center justify-center gap-2 px-3 text-muted ${content_top_padding} ${content_bottom_padding}`}
          >
            <Loader2 size={20} className="animate-spin" />
            <p className="text-[13px]">正在加载历史会话…</p>
          </div>
        ) : error ? (
          <div
            className={`flex min-h-full flex-1 flex-col items-center justify-center px-3 ${content_top_padding} ${content_bottom_padding}`}
          >
            <EmptyState
              icon={<AlertCircle size={22} />}
              title="加载历史会话失败"
              description={error}
              action={
                <Button variant="secondary" onClick={() => void load_initial()}>
                  重试
                </Button>
              }
            />
          </div>
        ) : items.length === 0 && visible_queue.length === 0 ? (
          <div
            className={`flex min-h-full flex-1 flex-col items-center justify-center px-3 ${content_top_padding} ${content_bottom_padding}`}
          >
            <EmptyState
              icon={<MessageSquare size={22} />}
              title="还没有历史会话"
              description="发送一条消息后，所有非临时会话都会按时间汇总到这里。"
            />
          </div>
        ) : (
          <ChatColumnWidthProvider store={column_store}>
            <HistoryVirtualList
              items={items}
              is_compact_bottom={(item) => Boolean(item.compact_bottom)}
              footer={
                visible_queue.length > 0 ? (
                  <div className={items.length > 0 ? "-mt-2.5" : undefined}>
                    <PendingQueueList
                      items={visible_queue}
                      conversation_id={bound_conversation_id}
                    />
                  </div>
                ) : null
              }
              footer_fingerprint={queue_tail_fingerprint}
              is_smooth_scrolling_ref={is_smooth_scrolling_ref}
              on_smooth_scroll_change={scroll_bottom.sync}
              render_item={(item) => (
                <HistoryRoundItem
                  node={item.node}
                  conversation_id={item.conversation_id}
                  segment_label={item.segment_label}
                  is_generating={item.is_generating}
                  model_selection={item.model_selection}
                  pending_approval={item.pending_approval}
                  on_resolve_approval={item.on_resolve_approval}
                  nodes={item.nodes}
                  on_edit={item.on_edit}
                  on_delete={item.on_delete}
                  on_regenerate={item.on_regenerate}
                  on_activate={item.on_activate}
                  on_retry={item.on_retry}
                  on_view_process={item.on_view_process}
                  open_actions_node_id={open_actions_node_id}
                  on_actions_open_change={setOpenActionsNodeId}
                />
              )}
              estimate_height={estimate_history_item_height}
              scroll_ref={scroll_ref}
              scroll_to_bottom_nonce={scroll_to_bottom_nonce}
              has_more_older={has_more_older}
              is_loading_older={is_loading_older}
              on_load_older={() => void load_older()}
              on_top_item_change={handle_top_item_change}
              on_column_width_change={handle_column_width_change}
            />
          </ChatColumnWidthProvider>
        )}
      </ElasticScrollView>

      <ScrollToBottomButton
        visible={scroll_bottom.is_visible}
        on_click={scroll_bottom.scroll_to_bottom}
      />

      <ProcessDrawer
        open={process_target !== null}
        rounds={process_rounds}
        active_round_id={process_target?.assistant_node_id ?? null}
        on_select_round={(round_id) =>
          setProcessTarget((previous) =>
            previous ? { ...previous, assistant_node_id: round_id } : previous,
          )
        }
        on_close={() => setProcessTarget(null)}
      />
    </>
  );
}
