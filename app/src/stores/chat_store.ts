import { create } from "zustand";
import {
  activateNode as activateNodeApi,
  deleteNode as deleteNodeApi,
  editNode as editNodeApi,
  getConversation,
  listActiveGenerations as listActiveGenerationsApi,
} from "@/api/conversation_api";
import {
  regenerateMessage as regenerateMessageApi,
  resolveToolApproval as resolveToolApprovalApi,
  sendMessage as sendMessageApi,
  steerGeneration as steerGenerationApi,
  stopGeneration as stopGenerationApi,
} from "@/api/chat_api";
import { ApiError } from "@/api/transport";
import {
  DEFAULT_CHAT_PROCESS_SETTINGS,
  getChatProcessSettings,
  saveChatProcessSettings,
} from "@/api/app_api";
import type {
  ActiveGeneration,
  ChatProcessSettings,
  ChatStreamEvent,
  ConversationAttachment,
  ConversationNode,
  ConversationSnapshot,
  ConversationSummary,
  MessageBlock,
  ModelReasoningEffort,
  SummaryItem,
  ToolApprovalDecision,
  ToolApprovalRequest,
  ToolCallView,
} from "@/types/domain";
import {
  buildActivePath,
  countChildNodes,
  findBranchInfo,
  type BranchInfo,
} from "@/shared/lib/branch";
import { generateId } from "@/shared/lib/id";
import { readErrorMessage, useAppStore } from "@/stores/app_store";
import { useSessionStore } from "@/stores/session_store";

export interface SendMessageOptions {
  /** 本次请求使用的模型配置；为空时使用默认配置。 */
  modelConfigId?: string | null;
  /** 本次请求的具体模型；为空时使用配置的主模型。 */
  model?: string | null;
  /** 本次请求的思考强度临时覆盖；为空时走模型/厂商默认。 */
  reasoningEffort?: ModelReasoningEffort | null;
  /** 当前没有会话时，首条消息是否创建临时会话。 */
  isTemp?: boolean;
  /** 随消息发送的文件提取文本。 */
  attachments?: ConversationAttachment[];
  /** 显式指定目标会话（队列泵后台补发时使用）；不传则用当前查看的会话。 */
  conversationId?: string | null;
}

export interface QueuedChatMessage {
  id: string;
  content: string;
  attachments: ConversationAttachment[];
  model_config_id: string | null;
  model: string | null;
  reasoning_effort: ModelReasoningEffort | null;
  is_temp: boolean;
  created_at: number;
  /** 已交给队列泵发送，进入「原位转正」视觉态（不再显示「待发送」标签）。 */
  promoting: boolean;
  /** 后端 Started 回传的正式用户节点 id；快照含该节点后原子撤下队列气泡。 */
  promoted_node_id: string | null;
}

export interface PromotionFlipRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ChatState {
  conversation_id: string | null;
  conversation: ConversationSummary | null;
  nodes: ConversationNode[];
  node_index: Record<string, ConversationNode>;
  active_node_id: string | null;
  request_id: string | null;
  assistant_node_id: string | null;
  is_generating: boolean;
  /** 当前视图是否接着一条本地事件通道；刷新后断开时为 false，需要轮询。 */
  is_stream_connected: boolean;
  /**
   * 正在生成的会话 id 列表；唯一来源是后端 `list_active_generations`。
   * 侧栏标记只读这一份数据，保证切走、切回、刷新后一致。
   */
  active_generation_ids: string[];
  /** 「待发送」队列，按会话 id 键控；新会话首条未回 started 前用空串键。 */
  queued_messages: Record<string, QueuedChatMessage[]>;
  is_loading: boolean;
  /** 后端当前等待用户决策的工具调用；非审批期间为 null。 */
  pending_approval: ToolApprovalRequest | null;
  /** 聊天过程展示与思考摘要配置。 */
  process_settings: ChatProcessSettings;
  last_error: string | null;
  /** 最近一次错误的错误码，供 `notConfigured` 等场景分支处理。 */
  last_error_code: string | null;
  loadConversation: (conversation_id: string) => Promise<void>;
  /** 仅重新拉取当前会话快照，不清空界面。 */
  refreshSnapshot: () => Promise<void>;
  /** 一次拉取全部在跑的生成，恢复/清理所有会话的侧栏脉冲。 */
  syncActiveGenerations: () => Promise<void>;
  /** 读取聊天过程与思考摘要配置。 */
  refreshProcessSettings: () => Promise<void>;
  /** 更新聊天过程与思考摘要配置。 */
  updateProcessSettings: (settings: ChatProcessSettings) => Promise<boolean>;
  clear: () => void;
  /** 返回是否发送成功；失败时调用方负责回填草稿。生成中会自动转入「待发送」并请求 step 让位。 */
  sendMessage: (content: string, options?: SendMessageOptions) => Promise<boolean>;
  /** 显式加入「待发送」队列并触发 step 让位；返回队列项 id 供入队飞行动画定位。 */
  enqueueMessage: (content: string, options?: SendMessageOptions) => string | null;
  stopGeneration: () => Promise<void>;
  /** 提交当前待审批工具的决策；返回是否提交成功。 */
  resolveToolApproval: (decision: ToolApprovalDecision) => Promise<boolean>;
  regenerateMessage: (
    assistant_node_id: string,
    options?: SendMessageOptions,
  ) => Promise<void>;
  /** 以下编辑类操作返回是否成功，供调用方决定是否提示成功。 */
  editNode: (node_id: string, content: string) => Promise<boolean>;
  deleteNode: (node_id: string) => Promise<boolean>;
  activateNode: (node_id: string) => Promise<boolean>;
}

function buildNodeIndex(nodes: ConversationNode[]): Record<string, ConversationNode> {
  return Object.fromEntries(nodes.map((node) => [node.id, node])) as Record<
    string,
    ConversationNode
  >;
}

/** 一条在跑的生成流；会话切换时各自保留归属，互不覆盖。 */
interface ActiveStream {
  request_id: string;
  /** 后端创建会话前为 null（新会话首条消息）。 */
  conversation_id: string | null;
  /** 当前绑定的助手节点；切回会话时用它继续跟随。 */
  assistant_node_id: string | null;
  /** 快照到达前的增量缓冲；只有当前视图的流会增长。 */
  buffer: string;
  /** 思考增量的独立缓冲，避免与正文混在一起。 */
  reasoning_buffer: string;
  /** 快照到达前的结构化块与过程摘要缓冲。 */
  buffered_blocks: MessageBlock[];
  buffered_process_items: SummaryItem[];
  /** 队列泵本次发送对应的队列项 id，顺序与合并后的批次一致。 */
  pump_queue_item_ids?: string[];
  queue_key?: string;
  /** 本轮已向该流发出过 step 让位请求：done(interrupted) 时立即标记 steered，避免闪「已中断」。 */
  steer_requested?: boolean;
}

/** 以会话 id 键控的在跑流；新会话 started 前用空串占位。 */
const active_streams = new Map<string, ActiveStream>();
/** 刷新后事件通道已断开、但后端仍在生成的会话；只能轮询，停止仍可用。 */
const detached_streams = new Map<string, { request_id: string; steer_requested?: boolean }>();
/** 正在执行批量转正的队列键，防并发泵重入。 */
const pumping_queues = new Set<string>();
/** 转正前最后一刻的待发送气泡矩形，供真实用户气泡挂载后做纯 transform FLIP。 */
const promotion_flip_rects = new Map<string, { rect: PromotionFlipRect; captured_at: number }>();
const PROMOTION_FLIP_TTL_MS = 5000;
/** 单次批量转正上限，与后端 MAX_BATCH_USER_MESSAGES 对齐。 */
const MAX_BATCH_PROMOTE = 20;

function prune_stale_promotion_rects(now: number): void {
  for (const [id, entry] of promotion_flip_rects) {
    if (now - entry.captured_at > PROMOTION_FLIP_TTL_MS) {
      promotion_flip_rects.delete(id);
    }
  }
}

export function take_promotion_flip_rect(node_id: string): PromotionFlipRect | null {
  const entry = promotion_flip_rects.get(node_id);
  if (!entry) {
    return null;
  }
  promotion_flip_rects.delete(node_id);
  if (Date.now() - entry.captured_at > PROMOTION_FLIP_TTL_MS) {
    return null;
  }
  return entry.rect;
}

function streamKey(conversation_id: string | null): string {
  return conversation_id ?? "";
}

export const useChatStore = create<ChatState>()((set, get) => {
  /** 只允许最后一次快照请求落地，避免 started/done 两次刷新乱序。 */
  let snapshot_token = 0;
  /** 只允许最后一次会话加载落地，避免快速切换时慢响应覆盖当前会话。 */
  let load_token = 0;

  /** 当前视图对应的本地流（空白新会话用空串键）。 */
  function findViewStream(): ActiveStream | null {
    return active_streams.get(streamKey(get().conversation_id)) ?? null;
  }

  /** 重新计算当前视图的生成状态；流变化后调用。侧栏标记不在这里维护。 */
  function syncStreamState(): void {
    const current_id = get().conversation_id;
    const stream = active_streams.get(streamKey(current_id)) ?? null;
    const detached = current_id ? detached_streams.get(current_id) : undefined;
    set({
      is_generating: Boolean(stream) || Boolean(detached),
      is_stream_connected: Boolean(stream),
      request_id: stream?.request_id ?? detached?.request_id ?? null,
      assistant_node_id: stream?.assistant_node_id ?? null,
    });
  }

  /** 以后端快照为准同步断连标记；仅在状态实际变化时重算，避免轮询抖动。 */
  function syncDetachedStream(
    conversation_id: string,
    active_request_id: string | null,
  ): void {
    const existing = detached_streams.get(conversation_id);
    if (active_request_id) {
      if (existing?.request_id === active_request_id) {
        return;
      }
      detached_streams.set(conversation_id, { request_id: active_request_id });
    } else {
      if (!existing) {
        return;
      }
      detached_streams.delete(conversation_id);
    }
    syncStreamState();
  }

  function reportError(error: unknown, fallback: string): string {
    const message = readErrorMessage(error, fallback);
    set({
      last_error: message,
      last_error_code: error instanceof ApiError ? error.code : null,
    });
    useAppStore.getState().pushToast(message, "error");
    return message;
  }

  /**
   * 刷新页面时后端可能尚未把工具轨迹写入节点，但 `pendingApproval` 已是权威数据。
   * 这里只补一张占位卡片，参数与审批请求完全来自快照，不推断审批结果。
   */
  function attachPendingApprovalToolCall(
    snapshot: ConversationSnapshot,
  ): ConversationNode[] {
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

  function capture_promotion_rects(
    items: readonly QueuedChatMessage[],
    node_index: Record<string, ConversationNode>,
  ): void {
    if (typeof document === "undefined") {
      return;
    }
    const now = Date.now();
    prune_stale_promotion_rects(now);
    for (const item of items) {
      const target_id = item.promoted_node_id;
      if (!target_id || !node_index[target_id]) {
        continue;
      }
      const root_el = document.querySelector<HTMLElement>(
        `[data-queued-bubble-id="${CSS.escape(item.id)}"]`,
      );
      const bubble_el =
        root_el?.querySelector<HTMLElement>("[data-flight-bubble]") ??
        root_el?.querySelector<HTMLElement>(".animated-bubble-outer") ??
        root_el;
      if (!bubble_el) {
        continue;
      }
      const rect = bubble_el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        promotion_flip_rects.set(target_id, {
          rect: {
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
          },
          captured_at: now,
        });
      }
    }
  }

  function applySnapshot(snapshot: ConversationSnapshot): void {
    const nodes = attachPendingApprovalToolCall(snapshot);
    const node_index = buildNodeIndex(nodes);
    const queue_key = streamKey(snapshot.conversation.id);
    const current_queue = get().queued_messages[queue_key] ?? [];
    let next_queued = get().queued_messages;
    if (current_queue.some((item) => item.promoted_node_id && node_index[item.promoted_node_id])) {
      capture_promotion_rects(current_queue, node_index);
      const remaining = current_queue.filter(
        (item) => !item.promoted_node_id || !node_index[item.promoted_node_id],
      );
      next_queued = { ...next_queued };
      if (remaining.length > 0) {
        next_queued[queue_key] = remaining;
      } else {
        delete next_queued[queue_key];
      }
    }
    set({
      conversation_id: snapshot.conversation.id,
      conversation: snapshot.conversation,
      nodes,
      node_index,
      active_node_id: snapshot.activeNodeId,
      pending_approval: snapshot.pendingApproval ?? null,
      queued_messages: next_queued,
    });
  }

  function patchAssistantNode(node_id: string, patch: Partial<ConversationNode>): void {
    set((state) => {
      const node = state.node_index[node_id];
      if (!node) {
        return state;
      }
      const updated = { ...node, ...patch };
      return {
        nodes: state.nodes.map((item) => (item.id === node_id ? updated : item)),
        node_index: { ...state.node_index, [node_id]: updated },
      };
    });
  }

  /** 插入或更新助手节点内的一次工具轨迹；工具事件不改变节点状态。 */
  function patchToolCall(
    node_id: string,
    tool_call_id: string,
    patch: Partial<ToolCallView>,
  ): void {
    set((state) => {
      const node = state.node_index[node_id];
      if (!node) {
        return state;
      }
      const existing = node.toolCalls.find((call) => call.id === tool_call_id);
      const tool_calls = existing
        ? node.toolCalls.map((call) =>
            call.id === tool_call_id ? { ...call, ...patch } : call,
          )
        : [
            ...node.toolCalls,
            {
              id: tool_call_id,
              serverId: "",
              toolName: "",
              modelName: "",
              argumentsJson: "",
              status: "running",
              resultPreview: null,
              errorMessage: null,
              approvalSummary: null,
              approvalRequestedAt: null,
              approvalResolvedAt: null,
              startedAt: Date.now(),
              finishedAt: null,
              ...patch,
            } satisfies ToolCallView,
          ];
      const updated = { ...node, toolCalls: tool_calls, updatedAt: Date.now() };
      return {
        nodes: state.nodes.map((item) => (item.id === node_id ? updated : item)),
        node_index: { ...state.node_index, [node_id]: updated },
      };
    });
  }

  /** 刷新恢复的审批卡片没有记录 assistant_node_id，按工具调用 id 反查所属节点。 */
  function findNodeIdByToolCall(tool_call_id: string): string | null {
    const node = get().nodes.find((item) =>
      item.toolCalls.some((call) => call.id === tool_call_id),
    );
    return node?.id ?? null;
  }

  function clearPendingApprovalFor(tool_call_id: string): void {
    if (get().pending_approval?.toolCallId === tool_call_id) {
      set({ pending_approval: null });
    }
  }

  function appendAssistantText(node_id: string, text: string): void {
    const node = get().node_index[node_id];
    if (!node) {
      return;
    }
    patchAssistantNode(node_id, {
      content: node.content + text,
      status: "streaming",
      updatedAt: Date.now(),
    });
  }

  function appendAssistantReasoning(node_id: string, text: string): void {
    const node = get().node_index[node_id];
    if (!node) {
      return;
    }
    patchAssistantNode(node_id, {
      reasoningContent: (node.reasoningContent ?? "") + text,
      status: "streaming",
      updatedAt: Date.now(),
    });
  }

  function mergeBlocks(existing: MessageBlock[], incoming: MessageBlock[]): MessageBlock[] {
    const next = [...existing];
    for (const block of incoming) {
      const idx = next.findIndex((item) => item.id === block.id);
      if (idx >= 0) {
        next[idx] = block;
      } else {
        next.push(block);
      }
    }
    return next;
  }

  function mergeProcessItems(existing: SummaryItem[], incoming: SummaryItem[]): SummaryItem[] {
    const next = [...existing];
    for (const item of incoming) {
      const idx = next.findIndex((x) => x.id === item.id);
      if (idx >= 0) {
        next[idx] = item;
      } else {
        next.push(item);
      }
    }
    return next;
  }

  function startAssistantBlock(node_id: string, block_id: string, created_at: number): void {
    const node = get().node_index[node_id];
    if (!node) {
      return;
    }
    const blocks = node.blocks ?? [];
    if (blocks.some((item) => item.id === block_id)) {
      return;
    }
    patchAssistantNode(node_id, {
      blocks: [...blocks, { kind: "text", id: block_id, content: "", createdAt: created_at }],
      status: "streaming",
      updatedAt: Date.now(),
    });
  }

  function appendAssistantBlockDelta(node_id: string, block_id: string, text: string): void {
    const node = get().node_index[node_id];
    if (!node) {
      return;
    }
    const blocks = node.blocks ?? [];
    const exists = blocks.some((item) => item.id === block_id);
    const next_blocks: MessageBlock[] = exists
      ? blocks.map((item) =>
          item.kind === "text" && item.id === block_id
            ? { ...item, content: item.content + text }
            : item,
        )
      : [...blocks, { kind: "text", id: block_id, content: text, createdAt: Date.now() }];
    patchAssistantNode(node_id, {
      blocks: next_blocks,
      status: "streaming",
      updatedAt: Date.now(),
    });
  }

  function upsertAssistantBlock(node_id: string, block: MessageBlock): void {
    const node = get().node_index[node_id];
    if (!node) {
      return;
    }
    patchAssistantNode(node_id, {
      blocks: mergeBlocks(node.blocks ?? [], [block]),
      status: "streaming",
      updatedAt: Date.now(),
    });
  }

  function upsertAssistantProcessItem(node_id: string, item: SummaryItem): void {
    const node = get().node_index[node_id];
    if (!node) {
      return;
    }
    patchAssistantNode(node_id, {
      processItems: mergeProcessItems(node.processItems ?? [], [item]),
      status: "streaming",
      updatedAt: Date.now(),
    });
  }

  function flushBufferedStreamData(stream: ActiveStream, assistant_node_id: string): void {
    const buffered = stream.buffer;
    const buffered_reasoning = stream.reasoning_buffer;
    const buffered_blocks = stream.buffered_blocks;
    const buffered_items = stream.buffered_process_items;
    stream.buffer = "";
    stream.reasoning_buffer = "";
    stream.buffered_blocks = [];
    stream.buffered_process_items = [];
    if (buffered_reasoning) {
      appendAssistantReasoning(assistant_node_id, buffered_reasoning);
    }
    if (buffered) {
      appendAssistantText(assistant_node_id, buffered);
    }
    if (buffered_blocks.length > 0) {
      const node = get().node_index[assistant_node_id];
      if (node) {
        patchAssistantNode(assistant_node_id, {
          blocks: mergeBlocks(node.blocks ?? [], buffered_blocks),
        });
      }
    }
    if (buffered_items.length > 0) {
      const node = get().node_index[assistant_node_id];
      if (node) {
        patchAssistantNode(assistant_node_id, {
          processItems: mergeProcessItems(node.processItems ?? [], buffered_items),
        });
      }
    }
  }

  async function reloadSnapshot(): Promise<void> {
    const conversation_id = get().conversation_id;
    if (!conversation_id) {
      return;
    }
    const token = (snapshot_token += 1);
    try {
      const snapshot = await getConversation(conversation_id);
      if (token !== snapshot_token || get().conversation_id !== conversation_id) {
        return;
      }
      applySnapshot(snapshot);
      const stream = active_streams.get(conversation_id);
      if (
        stream &&
        (stream.buffer ||
          stream.reasoning_buffer ||
          stream.buffered_blocks.length > 0 ||
          stream.buffered_process_items.length > 0)
      ) {
        const assistant_node_id = stream.assistant_node_id ?? get().assistant_node_id;
        if (assistant_node_id) {
          flushBufferedStreamData(stream, assistant_node_id);
        }
      }
      // 后端快照是「是否仍在生成」的唯一真相：断连标记据此增删。
      if (active_streams.has(conversation_id)) {
        if (detached_streams.delete(conversation_id)) {
          syncStreamState();
        }
      } else {
        syncDetachedStream(conversation_id, snapshot.activeRequestId);
      }
      void pumpQueuedMessages(conversation_id);
    } catch (error) {
      set({ last_error: readErrorMessage(error, "加载会话失败") });
    }
  }

  function handleStreamEvent(event: ChatStreamEvent, stream: ActiveStream): void {
    if (event.type === "started") {
      // 记录这条流所属的会话；多个会话可以各自有一条在跑的生成。
      const previous_key = streamKey(stream.conversation_id);
      stream.conversation_id = event.conversationId;
      stream.assistant_node_id = event.assistantNodeId;
      if (active_streams.get(previous_key) === stream) {
        active_streams.delete(previous_key);
      }
      active_streams.set(event.conversationId, stream);
      // 侧栏需要立刻出现这个会话（含生成中标记）。
      void useSessionStore.getState().refresh();
      // 后端已登记这条生成，用权威列表校准侧栏标记。
      void get().syncActiveGenerations();
      const current_id = get().conversation_id;
      if (current_id !== null && current_id !== event.conversationId) {
        syncStreamState();
        // 用户已在别的会话里，界面不改，生成继续在后台跑。
        return;
      }
      stream.buffer = "";
      stream.reasoning_buffer = "";
      stream.buffered_blocks = [];
      stream.buffered_process_items = [];
      set({
        conversation_id: event.conversationId,
        assistant_node_id: event.assistantNodeId,
        request_id: event.requestId,
        is_generating: true,
        is_stream_connected: true,
        pending_approval: null,
      });
      void reloadSnapshot();
      return;
    }
    if (!stream.conversation_id || get().conversation_id !== stream.conversation_id) {
      return;
    }
    switch (event.type) {
      case "delta": {
        const assistant_node_id = get().assistant_node_id;
        if (!assistant_node_id || !get().node_index[assistant_node_id]) {
          stream.buffer += event.text;
          return;
        }
        appendAssistantText(assistant_node_id, event.text);
        break;
      }
      case "reasoningDelta": {
        const assistant_node_id = get().assistant_node_id;
        if (!assistant_node_id || !get().node_index[assistant_node_id]) {
          stream.reasoning_buffer += event.text;
          return;
        }
        appendAssistantReasoning(assistant_node_id, event.text);
        break;
      }
      case "blockStarted": {
        const assistant_node_id = get().assistant_node_id;
        if (!assistant_node_id || !get().node_index[assistant_node_id]) {
          stream.buffered_blocks = mergeBlocks(stream.buffered_blocks, [
            { kind: "text", id: event.blockId, content: "", createdAt: event.createdAt },
          ]);
          return;
        }
        startAssistantBlock(assistant_node_id, event.blockId, event.createdAt);
        break;
      }
      case "blockDelta": {
        const assistant_node_id = get().assistant_node_id;
        if (!assistant_node_id || !get().node_index[assistant_node_id]) {
          const exists = stream.buffered_blocks.some((item) => item.id === event.blockId);
          stream.buffered_blocks = exists
            ? stream.buffered_blocks.map((item) =>
                item.kind === "text" && item.id === event.blockId
                  ? { ...item, content: item.content + event.text }
                  : item,
              )
            : [
                ...stream.buffered_blocks,
                { kind: "text", id: event.blockId, content: event.text, createdAt: Date.now() },
              ];
          return;
        }
        appendAssistantBlockDelta(assistant_node_id, event.blockId, event.text);
        break;
      }
      case "blockAdded": {
        const assistant_node_id = get().assistant_node_id;
        if (!assistant_node_id || !get().node_index[assistant_node_id]) {
          stream.buffered_blocks = mergeBlocks(stream.buffered_blocks, [event.block]);
          return;
        }
        upsertAssistantBlock(assistant_node_id, event.block);
        break;
      }
      case "summaryItemAdded":
      case "summaryItemUpdated": {
        const assistant_node_id = get().assistant_node_id;
        if (!assistant_node_id || !get().node_index[assistant_node_id]) {
          stream.buffered_process_items = mergeProcessItems(stream.buffered_process_items, [
            event.item,
          ]);
          return;
        }
        upsertAssistantProcessItem(assistant_node_id, event.item);
        break;
      }
      case "toolCallStarted": {
        const assistant_node_id = get().assistant_node_id;
        if (!assistant_node_id) {
          return;
        }
        patchToolCall(assistant_node_id, event.toolCallId, {
          serverId: event.serverId,
          toolName: event.toolName,
          status: "running",
          startedAt: Date.now(),
          finishedAt: null,
        });
        break;
      }
      case "toolCallReady": {
        const assistant_node_id = get().assistant_node_id;
        if (!assistant_node_id) {
          return;
        }
        patchToolCall(assistant_node_id, event.toolCallId, {
          argumentsJson: event.argumentsJson,
          ...(event.intent !== undefined ? { intent: event.intent } : {}),
        });
        break;
      }
      case "toolApprovalRequired": {
        const assistant_node_id = get().assistant_node_id;
        if (assistant_node_id) {
          patchToolCall(assistant_node_id, event.toolCallId, {
            serverId: event.serverId,
            toolName: event.toolName,
            argumentsJson: event.argumentsJson,
            status: "awaiting_approval",
            // 摘要随卡片一起保存，历史回放不再退化成裸 id。
            approvalSummary: event.summary ?? null,
            approvalRequestedAt: Date.now(),
            canAllowAlways: event.canAllowAlways,
          });
        }
        const request_id = get().request_id;
        const conversation_id = get().conversation_id;
        if (request_id && conversation_id) {
          set({
            pending_approval: {
              requestId: request_id,
              toolCallId: event.toolCallId,
              conversationId: conversation_id,
              serverId: event.serverId,
              toolName: event.toolName,
              argumentsJson: event.argumentsJson,
              summary: event.summary ?? null,
              canAllowAlways: event.canAllowAlways,
            },
          });
        }
        break;
      }
      case "toolCallFinished": {
        const assistant_node_id = get().assistant_node_id;
        if (assistant_node_id) {
          patchToolCall(assistant_node_id, event.toolCallId, {
            status: event.status,
            resultPreview: event.resultPreview,
            errorMessage: event.errorMessage,
            // 审批决策时刻：卡片据此把等待时间从执行耗时里剔除。
            approvalResolvedAt:
              get().pending_approval?.toolCallId === event.toolCallId
                ? Date.now()
                : undefined,
            finishedAt: Date.now(),
          });
        }
        clearPendingApprovalFor(event.toolCallId);
        break;
      }
      case "contextCompacted": {
        const kind_label = event.kind === "micro" ? "清理旧工具输出" : "摘要较早对话";
        useAppStore.getState().pushToast(`已压缩较早上下文（${kind_label}）`, "info");
        break;
      }
      case "done": {
        const assistant_node_id = get().assistant_node_id;
        set((state) => {
          const node = assistant_node_id ? state.node_index[assistant_node_id] : undefined;
          if (!node || !assistant_node_id) {
            return { pending_approval: null };
          }
          const updated: ConversationNode = {
            ...node,
            content: event.content,
            reasoningContent: event.reasoningContent,
            status: event.status,
            toolCalls: event.toolCalls,
            ...(stream.steer_requested && event.status === "interrupted"
              ? { steered: true }
              : {}),
            ...(event.blocks ? { blocks: event.blocks } : {}),
            ...(event.processItems ? { processItems: event.processItems } : {}),
            updatedAt: Date.now(),
          };
          return {
            nodes: state.nodes.map((item) => (item.id === assistant_node_id ? updated : item)),
            node_index: { ...state.node_index, [assistant_node_id]: updated },
            pending_approval: null,
          };
        });
        // 终态后流式命令会立刻进入 finally 统一执行快照与活跃任务同步，避免此处重复发 IPC。
        break;
      }
      case "error": {
        const assistant_node_id = get().assistant_node_id;
        set((state) => {
          const node = assistant_node_id ? state.node_index[assistant_node_id] : undefined;
          if (!node || !assistant_node_id) {
            return { last_error: event.message, last_error_code: null, pending_approval: null };
          }
          const updated: ConversationNode = {
            ...node,
            status: "error",
            updatedAt: Date.now(),
          };
          return {
            last_error: event.message,
            last_error_code: null,
            pending_approval: null,
            nodes: state.nodes.map((item) => (item.id === assistant_node_id ? updated : item)),
            node_index: { ...state.node_index, [assistant_node_id]: updated },
          };
        });
        useAppStore.getState().pushToast(event.message, "error");
        break;
      }
    }
  }

  function is_key_generating(key: string): boolean {
    return (
      active_streams.has(key) ||
      (key !== "" && detached_streams.has(key)) ||
      (key !== "" && get().active_generation_ids.includes(key))
    );
  }

  function clearQueueForKey(key: string): void {
    if (!get().queued_messages[key]?.length) {
      return;
    }
    set((state) => {
      const next = { ...state.queued_messages };
      delete next[key];
      return { queued_messages: next };
    });
  }

  function enqueueByKey(
    key: string,
    content: string,
    attachments: ConversationAttachment[],
    options?: SendMessageOptions,
  ): string {
    const item: QueuedChatMessage = {
      id: generateId(),
      content,
      attachments,
      model_config_id: options?.modelConfigId ?? null,
      model: options?.model ?? null,
      reasoning_effort: options?.reasoningEffort ?? null,
      is_temp: options?.isTemp ?? false,
      created_at: Date.now(),
      promoting: false,
      promoted_node_id: null,
    };
    set((state) => ({
      queued_messages: {
        ...state.queued_messages,
        [key]: [...(state.queued_messages[key] ?? []), item],
      },
    }));

    const request_steer_once = (): boolean => {
      const stream = active_streams.get(key);
      if (stream) {
        if (!stream.steer_requested) {
          stream.steer_requested = true;
          void steerGenerationApi(stream.request_id).catch(() => undefined);
        }
        return true;
      }
      const detached = key ? detached_streams.get(key) : undefined;
      if (detached) {
        if (!detached.steer_requested) {
          detached.steer_requested = true;
          void steerGenerationApi(detached.request_id).catch(() => undefined);
        }
        return true;
      }
      return false;
    };
    if (!request_steer_once()) {
      void get()
        .syncActiveGenerations()
        .then(() => {
          request_steer_once();
        });
    }
    void pumpQueuedMessages(key);
    return item.id;
  }

  interface ConversationStreamRun {
    conversation_id: string | null;
    content: string;
    options?: SendMessageOptions;
    extra_user_messages?: Array<{
      content: string;
      attachments?: ConversationAttachment[];
    }>;
    pump_queue_item_ids?: string[];
    queue_key?: string;
  }

  async function runConversationStream(params: ConversationStreamRun): Promise<boolean> {
    const { conversation_id, content, options } = params;
    const key = streamKey(conversation_id);
    if (active_streams.has(key)) {
      return false;
    }
    const attachments = options?.attachments ?? [];
    const request_id = generateId();
    const stream: ActiveStream = {
      request_id,
      conversation_id,
      assistant_node_id: null,
      buffer: "",
      reasoning_buffer: "",
      buffered_blocks: [],
      buffered_process_items: [],
      ...(params.pump_queue_item_ids
        ? {
            pump_queue_item_ids: params.pump_queue_item_ids,
            queue_key: params.queue_key ?? key,
          }
        : {}),
    };
    active_streams.set(key, stream);
    syncStreamState();
    set({
      pending_approval: null,
      last_error: null,
      last_error_code: null,
    });

    let succeeded = true;
    /** 本次请求是否收到过 started；收不到就拿不到后端创建的会话 id。 */
    let received_started = false;
    try {
      await sendMessageApi({
        conversationId: conversation_id,
        content,
        requestId: request_id,
        isTemp: options?.isTemp ?? false,
        modelConfigId: options?.modelConfigId ?? null,
        model: options?.model ?? null,
        reasoningEffort: options?.reasoningEffort ?? null,
        attachments,
        extraUserMessages: params.extra_user_messages,
        onEvent: (event) => {
          if (event.type === "started") {
            received_started = true;
            const is_pump = Boolean(stream.pump_queue_item_ids);
            const effective_queue_key =
              stream.queue_key === "" ? event.conversationId : (stream.queue_key ?? event.conversationId);
            set((state) => {
              let next_queues = state.queued_messages;
              const empty_items = next_queues[""];
              if (empty_items && empty_items.length > 0) {
                next_queues = {
                  ...next_queues,
                  [event.conversationId]: [
                    ...(next_queues[event.conversationId] ?? []),
                    ...empty_items,
                  ],
                };
                delete next_queues[""];
              }
              if (is_pump && stream.pump_queue_item_ids) {
                const user_ids = event.userNodeIds ?? [event.userNodeId];
                const mapping = new Map<string, string>();
                stream.pump_queue_item_ids.forEach((qid, index) => {
                  const node_id = user_ids[index];
                  if (node_id) {
                    mapping.set(qid, node_id);
                  }
                });
                const list = next_queues[effective_queue_key] ?? [];
                if (list.length > 0 && mapping.size > 0) {
                  next_queues = {
                    ...next_queues,
                    [effective_queue_key]: list.map((item) => {
                      const node_id = mapping.get(item.id);
                      return node_id ? { ...item, promoted_node_id: node_id } : item;
                    }),
                  };
                }
              }
              return next_queues === state.queued_messages
                ? state
                : { queued_messages: next_queues };
            });
          }
          handleStreamEvent(event, stream);
        },
      });
    } catch (error) {
      succeeded = false;
      if (stream.pump_queue_item_ids) {
        const target_queue_key =
          stream.queue_key === "" ? (stream.conversation_id ?? "") : (stream.queue_key ?? stream.conversation_id ?? "");
        // Started 已映射到真实节点的项由快照负责收口，不回退 promoting。
        set((state) => {
          const list = state.queued_messages[target_queue_key];
          if (!list) {
            return state;
          }
          return {
            queued_messages: {
              ...state.queued_messages,
              [target_queue_key]: list.map((item) =>
                stream.pump_queue_item_ids?.includes(item.id) && !item.promoted_node_id
                  ? { ...item, promoting: false }
                  : item,
              ),
            },
          };
        });
        if (error instanceof ApiError && error.code === "generationInProgress") {
          globalThis.setTimeout(() => {
            void pumpQueuedMessages(target_queue_key);
          }, 800);
        } else {
          reportError(error, "发送排队消息失败");
        }
      } else {
        reportError(error, "发送消息失败");
      }
    } finally {
      // 只回收这条流；其他会话的流继续各自运行。
      const stream_key = streamKey(stream.conversation_id);
      if (active_streams.get(stream_key) === stream) {
        active_streams.delete(stream_key);
      }
      syncStreamState();
      const post_tasks: Array<Promise<void>> = [get().syncActiveGenerations()];
      if (stream.conversation_id && get().conversation_id === stream.conversation_id) {
        post_tasks.push(reloadSnapshot());
      } else if (!stream.pump_queue_item_ids && succeeded && !received_started) {
        // started 事件丢失：后端可能已落库，但前端拿不到会话 id，
        // 不能停在空白页且草稿已清，提示用户从侧栏打开刚创建的会话。
        useAppStore
          .getState()
          .pushToast("未收到会话信息，请从左侧会话列表打开刚创建的会话", "error");
      }
      void useSessionStore.getState().refresh();
      // 并行收口快照与后端生成列表，避免串行瀑布拖慢排队消息起发。
      await Promise.all(post_tasks);
      void pumpQueuedMessages(stream_key);
    }
    return succeeded;
  }

  async function pumpQueuedMessages(key: string): Promise<void> {
    if (pumping_queues.has(key) || is_key_generating(key)) {
      return;
    }
    const queue = get().queued_messages[key] ?? [];
    const batch = queue
      .filter((item) => !item.promoting && !item.promoted_node_id)
      .slice(0, MAX_BATCH_PROMOTE);
    if (batch.length === 0) {
      return;
    }

    pumping_queues.add(key);
    let batch_succeeded = false;
    try {
      const ids = new Set(batch.map((item) => item.id));
      set((state) => ({
        queued_messages: {
          ...state.queued_messages,
          [key]: (state.queued_messages[key] ?? []).map((item) =>
            ids.has(item.id) ? { ...item, promoting: true } : item,
          ),
        },
      }));
      const [first, ...rest] = batch;
      batch_succeeded = await runConversationStream({
        conversation_id: key === "" ? null : key,
        content: first.content,
        options: {
          modelConfigId: first.model_config_id,
          model: first.model,
          reasoningEffort: first.reasoning_effort,
          isTemp: first.is_temp,
          attachments: first.attachments,
        },
        extra_user_messages: rest.map((item) => ({
          content: item.content,
          attachments: item.attachments,
        })),
        pump_queue_item_ids: batch.map((item) => item.id),
        queue_key: key,
      });
    } finally {
      pumping_queues.delete(key);
    }
    // 上一批运行期间又新入队的消息（或超过单批上限的余量）紧接着再泵一轮；
    // 失败时不立即自旋重试，交由下次生成结束或用户操作再触发。
    if (batch_succeeded) {
      const remaining = (get().queued_messages[key] ?? []).filter(
        (item) => !item.promoting && !item.promoted_node_id,
      );
      if (remaining.length > 0) {
        void pumpQueuedMessages(key);
      }
    }
  }

  return {
    conversation_id: null,
    conversation: null,
    nodes: [],
    node_index: {},
    active_node_id: null,
    request_id: null,
    assistant_node_id: null,
    is_generating: false,
    is_stream_connected: false,
    active_generation_ids: [],
    queued_messages: {},
    is_loading: false,
    pending_approval: null,
    process_settings: DEFAULT_CHAT_PROCESS_SETTINGS,
    last_error: null,
    last_error_code: null,

    loadConversation: async (conversation_id) => {
      if (get().conversation_id === conversation_id && get().is_loading) {
        return;
      }
      // 切换会话不再停止生成：只有用户点停止或删除会话才显式停止。
      if (get().conversation_id !== conversation_id) {
        promotion_flip_rects.clear();
      }
      const token = (load_token += 1);
      const stream = active_streams.get(conversation_id) ?? null;
      if (stream) {
        stream.buffer = "";
        stream.reasoning_buffer = "";
        stream.buffered_blocks = [];
        stream.buffered_process_items = [];
      }
      const detached = detached_streams.get(conversation_id);
      set({
        conversation_id,
        conversation: null,
        nodes: [],
        node_index: {},
        active_node_id: null,
        is_loading: true,
        is_generating: Boolean(stream) || Boolean(detached),
        is_stream_connected: Boolean(stream),
        request_id: stream?.request_id ?? detached?.request_id ?? null,
        assistant_node_id: stream?.assistant_node_id ?? null,
        pending_approval: null,
        last_error: null,
        last_error_code: null,
      });
      try {
        const snapshot = await getConversation(conversation_id);
        if (token !== load_token) {
          return;
        }
        applySnapshot(snapshot);
        // 切回正在生成的会话：绑定助手节点，后续增量继续跟随；
        // 快照里已包含后端节流落库的片段，无需等生成结束。
        const stream_after = active_streams.get(conversation_id) ?? null;
        if (stream_after) {
          // 本地事件通道仍在，断连标记没有意义。
          detached_streams.delete(conversation_id);
          const assistant_node_id =
            stream_after.assistant_node_id ??
            [...snapshot.nodes]
              .reverse()
              .find((node) => node.role === "assistant" && node.status === "streaming")
              ?.id ??
            null;
          stream_after.assistant_node_id = assistant_node_id;
          set({
            is_loading: false,
            is_generating: true,
            is_stream_connected: true,
            request_id: stream_after.request_id,
            assistant_node_id,
          });
          if (
            assistant_node_id &&
            (stream_after.buffer ||
              stream_after.reasoning_buffer ||
              stream_after.buffered_blocks.length > 0 ||
              stream_after.buffered_process_items.length > 0)
          ) {
            flushBufferedStreamData(stream_after, assistant_node_id);
          }
        } else {
          // 以快照为唯一判据：activeRequestId 为空时必须无条件清掉断连标记并重算脉冲，
          // 不能等轮询兜底，否则刷新后切走会永久残留。
          syncDetachedStream(conversation_id, snapshot.activeRequestId);
          set({ is_loading: false });
        }
      } catch (error) {
        if (token !== load_token) {
          return;
        }
        set({
          is_loading: false,
          last_error: readErrorMessage(error, "加载会话失败"),
        });
      }
    },

    refreshSnapshot: async () => {
      await reloadSnapshot();
    },

    refreshProcessSettings: async () => {
      try {
        const settings = await getChatProcessSettings();
        set({ process_settings: settings });
      } catch {
        // 读取失败沿用默认配置，不阻塞对话。
      }
    },

    updateProcessSettings: async (settings) => {
      try {
        const saved = await saveChatProcessSettings(settings);
        set({ process_settings: saved });
        return true;
      } catch (error) {
        reportError(error, "保存过程展示配置失败");
        return false;
      }
    },

    syncActiveGenerations: async () => {
      let items: ActiveGeneration[];
      try {
        items = await listActiveGenerationsApi();
      } catch {
        // 后台校准失败不打扰用户；下次轮询或会话加载会再对齐。
        return;
      }
      const active_ids = Array.from(
        new Set(items.map((item) => item.conversationId)),
      );
      const previous_ids = get().active_generation_ids;
      const is_same =
        previous_ids.length === active_ids.length &&
        active_ids.every((conversation_id) => previous_ids.includes(conversation_id));
      if (!is_same) {
        // 侧栏标记的唯一权威：每次成功响应都整体覆盖，不做本地增删推测。
        set({ active_generation_ids: active_ids });
      }
      let changed = false;
      for (const conversation_id of [...detached_streams.keys()]) {
        // 后端已无该任务：脉冲与停止入口立即收口。
        if (!active_ids.includes(conversation_id)) {
          detached_streams.delete(conversation_id);
          changed = true;
        }
      }
      for (const item of items) {
        // 本地事件通道仍在的会话不需要断连标记。
        if (active_streams.has(item.conversationId)) {
          continue;
        }
        if (detached_streams.get(item.conversationId)?.request_id === item.requestId) {
          continue;
        }
        detached_streams.set(item.conversationId, { request_id: item.requestId });
        changed = true;
      }
      if (changed) {
        syncStreamState();
      }
      for (const qkey of Object.keys(get().queued_messages)) {
        if ((get().queued_messages[qkey]?.length ?? 0) > 0) {
          void pumpQueuedMessages(qkey);
        }
      }
    },

    clear: () => {
      // 新建会话/回到空白页不停止后台生成；只清空当前视图。
      load_token += 1;
      promotion_flip_rects.clear();
      set({
        conversation_id: null,
        conversation: null,
        nodes: [],
        node_index: {},
        active_node_id: null,
        is_loading: false,
        pending_approval: null,
        last_error: null,
        last_error_code: null,
      });
      syncStreamState();
    },

    sendMessage: async (content, options) => {
      const conversation_id =
        options?.conversationId !== undefined ? options.conversationId : get().conversation_id;
      const trimmed = content.trim();
      const key = streamKey(conversation_id);
      const attachments = options?.attachments ?? [];
      if (!trimmed && attachments.length === 0) {
        return false;
      }
      // 生成中：进入「待发送」并请求当前 step 让位，而不是直接丢弃。
      if (is_key_generating(key)) {
        enqueueByKey(key, trimmed, attachments, options);
        return true;
      }
      return runConversationStream({ conversation_id, content: trimmed, options });
    },

    enqueueMessage: (content, options) => {
      const trimmed = content.trim();
      const attachments = options?.attachments ?? [];
      if (!trimmed && attachments.length === 0) {
        return null;
      }
      const conversation_id =
        options?.conversationId !== undefined ? options.conversationId : get().conversation_id;
      const key = streamKey(conversation_id);
      return enqueueByKey(key, trimmed, attachments, options);
    },

    stopGeneration: async () => {
      const current_id = get().conversation_id;
      clearQueueForKey(streamKey(current_id));
      const request_id =
        findViewStream()?.request_id ??
        (current_id ? detached_streams.get(current_id)?.request_id : undefined) ??
        get().request_id;
      if (!request_id) {
        return;
      }
      try {
        await stopGenerationApi(request_id);
        // 停止已受理，立即用后端列表收口侧栏标记。
        await get().syncActiveGenerations();
      } catch (error) {
        reportError(error, "停止生成失败");
      }
    },

    resolveToolApproval: async (decision) => {
      const pending = get().pending_approval;
      if (!pending) {
        return false;
      }
      try {
        await resolveToolApprovalApi({
          requestId: pending.requestId,
          toolCallId: pending.toolCallId,
          decision,
        });
      } catch (error) {
        // 后端未确认前不假定成功：保留原状态，允许用户重试。
        reportError(error, "提交审批失败");
        return false;
      }
      // 后端已受理；本地先行展示，最终以快照与事件为准。
      const node_id = findNodeIdByToolCall(pending.toolCallId);
      if (node_id) {
        patchToolCall(node_id, pending.toolCallId, {
          status: decision === "deny" ? "denied" : "running",
          finishedAt: decision === "deny" ? Date.now() : null,
        });
      }
      set({ pending_approval: null });
      return true;
    },

    regenerateMessage: async (assistant_node_id, options) => {
      const conversation_id = get().conversation_id;
      if (!conversation_id || active_streams.has(conversation_id)) {
        return;
      }
      const request_id = generateId();
      const stream: ActiveStream = {
        request_id,
        conversation_id,
        assistant_node_id: null,
        buffer: "",
        reasoning_buffer: "",
        buffered_blocks: [],
        buffered_process_items: [],
      };
      active_streams.set(conversation_id, stream);
      syncStreamState();
      set({
        pending_approval: null,
        last_error: null,
        last_error_code: null,
      });
      try {
        await regenerateMessageApi({
          conversationId: conversation_id,
          assistantNodeId: assistant_node_id,
          requestId: request_id,
          modelConfigId: options?.modelConfigId ?? null,
          model: options?.model ?? null,
          reasoningEffort: options?.reasoningEffort ?? null,
          onEvent: (event) => handleStreamEvent(event, stream),
        });
      } catch (error) {
        reportError(error, "重新生成失败");
      } finally {
        if (active_streams.get(conversation_id) === stream) {
          active_streams.delete(conversation_id);
        }
        syncStreamState();
        if (get().conversation_id === conversation_id) {
          await reloadSnapshot();
        }
        void useSessionStore.getState().refresh();
        void get().syncActiveGenerations();
      }
    },

    editNode: async (node_id, content) => {
      const conversation_id = get().conversation_id;
      if (!conversation_id || !content.trim()) {
        return false;
      }
      try {
        const snapshot = await editNodeApi(conversation_id, node_id, content);
        applySnapshot(snapshot);
        void useSessionStore.getState().refresh();
        return true;
      } catch (error) {
        reportError(error, "编辑消息失败");
        return false;
      }
    },

    deleteNode: async (node_id) => {
      const conversation_id = get().conversation_id;
      if (!conversation_id) {
        return false;
      }
      try {
        const snapshot = await deleteNodeApi(conversation_id, node_id);
        applySnapshot(snapshot);
        void useSessionStore.getState().refresh();
        return true;
      } catch (error) {
        reportError(error, "删除消息失败");
        return false;
      }
    },

    activateNode: async (node_id) => {
      const conversation_id = get().conversation_id;
      if (!conversation_id) {
        return false;
      }
      try {
        const snapshot = await activateNodeApi(conversation_id, node_id);
        applySnapshot(snapshot);
        useSessionStore.getState().select(conversation_id);
        return true;
      } catch (error) {
        reportError(error, "切换分支失败");
        return false;
      }
    },
  };
});

/** 当前分支消息链（活跃节点回溯到根）。 */
export function selectActivePath(
  state: Pick<ChatState, "nodes" | "active_node_id">,
): ConversationNode[] {
  return buildActivePath(state.nodes, state.active_node_id);
}

/** 节点分支信息，供 `n/m` 切换器使用。 */
export function selectBranchInfo(
  state: Pick<ChatState, "nodes">,
  node_id: string,
): BranchInfo | null {
  return findBranchInfo(state.nodes, node_id);
}

/** 节点直接子节点数量。 */
export function selectChildCount(
  state: Pick<ChatState, "nodes">,
  node_id: string,
): number {
  return countChildNodes(state.nodes, node_id);
}

/**
 * 显式丢弃会话前调用：仅当目标会话正在后台生成时停止它。
 * 路由切换不再触发停止，删除会话是除「点停止」外的唯一停止入口。
 * 返回是否实际发起了停止，便于调用方等待流式节点落成终态。
 */
export async function stopGenerationForConversation(
  conversation_id: string,
): Promise<boolean> {
  useChatStore.setState((state) => {
    if (!state.queued_messages[conversation_id]?.length) {
      return state;
    }
    const next = { ...state.queued_messages };
    delete next[conversation_id];
    return { queued_messages: next };
  });
  const request_id =
    active_streams.get(conversation_id)?.request_id ??
    detached_streams.get(conversation_id)?.request_id;
  if (!request_id) {
    return false;
  }
  try {
    await stopGenerationApi(request_id);
    return true;
  } catch {
    return false;
  }
}
