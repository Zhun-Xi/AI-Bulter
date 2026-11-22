import { create } from "zustand";
import {
  activateNode as activateNodeApi,
  deleteNode as deleteNodeApi,
  editNode as editNodeApi,
  getConversation,
} from "@/api/conversation_api";
import {
  regenerateMessage as regenerateMessageApi,
  resolveToolApproval as resolveToolApprovalApi,
  sendMessage as sendMessageApi,
  stopGeneration as stopGenerationApi,
} from "@/api/chat_api";
import { ApiError } from "@/api/transport";
import type {
  ChatStreamEvent,
  ConversationNode,
  ConversationSnapshot,
  ConversationSummary,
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
  /** 当前没有会话时，首条消息是否创建临时会话。 */
  isTemp?: boolean;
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
  /**
   * 正在后台生成的会话 id；与当前视图无关，切走会话也不清除。
   * 供侧栏标记与「已有生成中会话」的发送守卫使用。
   */
  generating_conversation_id: string | null;
  is_loading: boolean;
  /** 后端当前等待用户决策的工具调用；非审批期间为 null。 */
  pending_approval: ToolApprovalRequest | null;
  last_error: string | null;
  /** 最近一次错误的错误码，供 `notConfigured` 等场景分支处理。 */
  last_error_code: string | null;
  loadConversation: (conversation_id: string) => Promise<void>;
  /** 仅重新拉取当前会话快照，不清空界面。 */
  refreshSnapshot: () => Promise<void>;
  clear: () => void;
  /** 返回是否发送成功；失败时调用方负责回填草稿。 */
  sendMessage: (content: string, options?: SendMessageOptions) => Promise<boolean>;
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

export const useChatStore = create<ChatState>()((set, get) => {
  /** 流式增量在快照尚未到达前的缓冲。 */
  let stream_buffer = "";
  /** 只允许最后一次快照请求落地，避免 started/done 两次刷新乱序。 */
  let snapshot_token = 0;
  /** 只允许最后一次会话加载落地，避免快速切换时慢响应覆盖当前会话。 */
  let load_token = 0;
  /** 本次生成对应的会话；首条消息由后端创建，started 事件回填。 */
  let stream_target_id: string | null = null;
  /** 本次生成对应的助手节点；切走再切回时用它重新绑定增量。 */
  let stream_assistant_node_id: string | null = null;
  /** 本次生成的请求 id；路由切换不再依赖它，只有显式停止才使用。 */
  let active_request_id: string | null = null;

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
      startedAt: Date.now(),
      finishedAt: null,
    };
    return snapshot.nodes.map((node) =>
      node.id === target.id
        ? { ...node, toolCalls: [...node.toolCalls, pending_call] }
        : node,
    );
  }

  function applySnapshot(snapshot: ConversationSnapshot): void {
    const nodes = attachPendingApprovalToolCall(snapshot);
    set({
      conversation_id: snapshot.conversation.id,
      conversation: snapshot.conversation,
      nodes,
      node_index: buildNodeIndex(nodes),
      active_node_id: snapshot.activeNodeId,
      pending_approval: snapshot.pendingApproval ?? null,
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
      stream_buffer += text;
      return;
    }
    patchAssistantNode(node_id, {
      content: node.content + text,
      status: "streaming",
      updatedAt: Date.now(),
    });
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
      if (stream_buffer) {
        const buffered = stream_buffer;
        stream_buffer = "";
        const assistant_node_id = get().assistant_node_id;
        if (assistant_node_id) {
          appendAssistantText(assistant_node_id, buffered);
        }
      }
    } catch (error) {
      set({ last_error: readErrorMessage(error, "加载会话失败") });
    }
  }

  function handleStreamEvent(event: ChatStreamEvent): void {
    if (event.type === "started") {
      // 先记录后台流的归属：即使此刻用户已切到别的会话，切回时也能继续跟随。
      stream_target_id = event.conversationId;
      stream_assistant_node_id = event.assistantNodeId;
      set({ generating_conversation_id: event.conversationId });
      // 侧栏需要立刻出现这个会话（含生成中标记）。
      void useSessionStore.getState().refresh();
      const current_id = get().conversation_id;
      if (current_id !== null && current_id !== event.conversationId) {
        // 用户已在别的会话里，界面不改，生成继续在后台跑。
        return;
      }
      stream_buffer = "";
      set({
        conversation_id: event.conversationId,
        assistant_node_id: event.assistantNodeId,
        request_id: event.requestId,
        pending_approval: null,
      });
      void reloadSnapshot();
      return;
    }
    if (!stream_target_id || get().conversation_id !== stream_target_id) {
      return;
    }
    switch (event.type) {
      case "delta": {
        const assistant_node_id = get().assistant_node_id;
        if (!assistant_node_id || !get().node_index[assistant_node_id]) {
          stream_buffer += event.text;
          return;
        }
        appendAssistantText(assistant_node_id, event.text);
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
        if (assistant_node_id) {
          patchAssistantNode(assistant_node_id, {
            content: event.content,
            status: event.status,
            toolCalls: event.toolCalls,
            updatedAt: Date.now(),
          });
        }
        set({ pending_approval: null });
        void reloadSnapshot();
        break;
      }
      case "error": {
        set({ last_error: event.message, last_error_code: null, pending_approval: null });
        useAppStore.getState().pushToast(event.message, "error");
        const assistant_node_id = get().assistant_node_id;
        if (assistant_node_id) {
          patchAssistantNode(assistant_node_id, {
            status: "error",
            updatedAt: Date.now(),
          });
        }
        void reloadSnapshot();
        break;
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
    generating_conversation_id: null,
    is_loading: false,
    pending_approval: null,
    last_error: null,
    last_error_code: null,

    loadConversation: async (conversation_id) => {
      if (get().conversation_id === conversation_id && get().is_loading) {
        return;
      }
      // 切换会话不再停止生成：只有用户点停止或删除会话才显式停止。
      const token = (load_token += 1);
      const follows_active_stream = stream_target_id === conversation_id;
      stream_buffer = "";
      set({
        conversation_id,
        conversation: null,
        nodes: [],
        node_index: {},
        active_node_id: null,
        is_loading: true,
        is_generating: follows_active_stream,
        request_id: follows_active_stream ? active_request_id : null,
        assistant_node_id: follows_active_stream ? stream_assistant_node_id : null,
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
        const assistant_node_id = follows_active_stream
          ? (get().assistant_node_id ??
            [...snapshot.nodes]
              .reverse()
              .find((node) => node.role === "assistant" && node.status === "streaming")
              ?.id ??
            null)
          : null;
        set({ is_loading: false, assistant_node_id });
        if (follows_active_stream && assistant_node_id && stream_buffer) {
          const buffered = stream_buffer;
          stream_buffer = "";
          appendAssistantText(assistant_node_id, buffered);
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

    clear: () => {
      // 新建会话/回到空白页不停止后台生成；只清空当前视图。
      load_token += 1;
      stream_buffer = "";
      set({
        conversation_id: null,
        conversation: null,
        nodes: [],
        node_index: {},
        active_node_id: null,
        request_id: null,
        assistant_node_id: null,
        is_generating: false,
        is_loading: false,
        pending_approval: null,
        last_error: null,
        last_error_code: null,
      });
    },

    sendMessage: async (content, options) => {
      const conversation_id = get().conversation_id;
      const trimmed = content.trim();
      if (!trimmed || get().is_generating) {
        return false;
      }
      // 全局只允许一条前端事件流：另一会话在后台生成时先提示停止。
      if (active_request_id !== null) {
        useAppStore
          .getState()
          .pushToast("另一个会话正在生成回复，请先停止后再发送", "info");
        return false;
      }
      const request_id = generateId();
      stream_buffer = "";
      stream_target_id = conversation_id;
      stream_assistant_node_id = null;
      active_request_id = request_id;
      set({
        is_generating: true,
        request_id,
        assistant_node_id: null,
        generating_conversation_id: conversation_id,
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
          content: trimmed,
          requestId: request_id,
          isTemp: options?.isTemp ?? false,
          modelConfigId: options?.modelConfigId ?? null,
          onEvent: (event) => {
            if (event.type === "started") {
              received_started = true;
            }
            handleStreamEvent(event);
          },
        });
      } catch (error) {
        succeeded = false;
        reportError(error, "发送消息失败");
      } finally {
        // 本次流仍是唯一活动流时才清理全局状态；目标会话可能已被后端创建。
        if (active_request_id === request_id) {
          const target_id = stream_target_id;
          active_request_id = null;
          stream_target_id = null;
          stream_assistant_node_id = null;
          set({
            is_generating: false,
            request_id: null,
            assistant_node_id: null,
            generating_conversation_id: null,
          });
          if (target_id && get().conversation_id === target_id) {
            await reloadSnapshot();
          } else if (succeeded && !received_started) {
            // started 事件丢失：后端可能已落库，但前端拿不到会话 id，
            // 不能停在空白页且草稿已清，提示用户从侧栏打开刚创建的会话。
            useAppStore
              .getState()
              .pushToast("未收到会话信息，请从左侧会话列表打开刚创建的会话", "error");
          }
        }
        void useSessionStore.getState().refresh();
      }
      return succeeded;
    },

    stopGeneration: async () => {
      const request_id = active_request_id ?? get().request_id;
      if (!request_id) {
        return;
      }
      try {
        await stopGenerationApi(request_id);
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
      if (!conversation_id || get().is_generating) {
        return;
      }
      if (active_request_id !== null) {
        useAppStore
          .getState()
          .pushToast("另一个会话正在生成回复，请先停止后再发送", "info");
        return;
      }
      const request_id = generateId();
      stream_buffer = "";
      stream_target_id = conversation_id;
      stream_assistant_node_id = null;
      active_request_id = request_id;
      set({
        is_generating: true,
        request_id,
        assistant_node_id: null,
        generating_conversation_id: conversation_id,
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
          onEvent: (event) => handleStreamEvent(event),
        });
      } catch (error) {
        reportError(error, "重新生成失败");
      } finally {
        if (active_request_id === request_id) {
          active_request_id = null;
          stream_target_id = null;
          stream_assistant_node_id = null;
          set({
            is_generating: false,
            request_id: null,
            assistant_node_id: null,
            generating_conversation_id: null,
          });
          if (get().conversation_id === conversation_id) {
            await reloadSnapshot();
          }
        }
        void useSessionStore.getState().refresh();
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
  const state = useChatStore.getState();
  if (state.generating_conversation_id !== conversation_id) {
    return false;
  }
  await state.stopGeneration();
  return true;
}
