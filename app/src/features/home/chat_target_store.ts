import { create } from "zustand";
import type { NavigateFunction } from "react-router-dom";
import { useChatStore } from "@/stores/chat_store";
import { useComposeDraftStore } from "@/stores/compose_draft_store";
import { useSessionStore } from "@/stores/session_store";
import { useHistoryStore } from "@/features/history/history_store";

/**
 * 会话内「当前聊天目标」：只在进程内存活，绝不写 localStorage。
 * - 在会话 A（不管最近还是早先的会话）里切去记忆/日程/设置，再点「聊天」→ 回到会话 A；
 * - 点「新建会话」→ 回到空白新会话草稿页，首句强制新建；
 * - 应用冷启动时强制重置为 new（见 AppShell 首次挂载初始化）。
 */
export type ChatTarget =
  | { type: "conversation"; id: string }
  | { type: "new" };

interface ChatTargetState {
  target: ChatTarget;
  /** 本次路由提交后需要强制按新会话处理：防止 ProactiveChatShell 旧闭包误绑。 */
  setConversationTarget: (id: string) => void;
  setNewTarget: () => void;
}

export const useChatTargetStore = create<ChatTargetState>()((set) => ({
  target: { type: "new" },
  setConversationTarget: (id) => set({ target: { type: "conversation", id } }),
  setNewTarget: () => set({ target: { type: "new" } }),
}));

/** 标记当前停留在会话 A：供点「新建会话」以外的入口切回聊天时恢复。 */
export function markConversationTarget(id: string): void {
  useChatTargetStore.getState().setConversationTarget(id);
  useSessionStore.getState().select(id);
  useComposeDraftStore.getState().clearNewSessionRequest();
  useComposeDraftStore.getState().resetDraftMode();
}

/**
 * 显式新建会话：清空聊天视图、设置 force_new，使下一次发送一定新建会话。
 * 同时让 chatTarget 指向 new，保证点其它页再回「聊天」仍是这个新会话草稿。
 *
 * 默认把草稿模式重置为普通；侧栏已选中「临时会话」时传 `preserveDraftMode: true`，
 * 让用户点「新建会话」直接进入临时会话草稿而不是被取消勾选。
 */
export function requestFreshNewSession(options?: { preserveDraftMode?: boolean }): void {
  useChatStore.getState().clear();
  useHistoryStore.getState().set_bound_conversation(null);
  useSessionStore.getState().select(null);
  if (!options?.preserveDraftMode) {
    useComposeDraftStore.getState().resetDraftMode();
  }
  useComposeDraftStore.getState().clearDraft();
  useComposeDraftStore.getState().requestNewSession();
  useChatTargetStore.getState().setNewTarget();
}

/**
 * 冷启动初始化（AppShell 首次挂载执行一次）：强制进入新会话，忽略旧 URL 携带的会话 id。
 */
export function initializeColdStartChatTarget(): void {
  requestFreshNewSession();
}

/**
 * 「聊天」导航统一入口：恢复上次停留的会话，或回到新建会话草稿页。
 */
export function navigateToChatTarget(navigate: NavigateFunction): void {
  const target = useChatTargetStore.getState().target;
  if (target.type === "conversation") {
    useComposeDraftStore.getState().clearNewSessionRequest();
    useSessionStore.getState().select(target.id);
    const chat = useChatStore.getState();
    if (chat.conversation_id !== target.id) {
      chat.clear();
      void chat.loadConversation(target.id);
    }
    void navigate("/chat");
    return;
  }

  requestFreshNewSession();
  void navigate("/chat");
}
