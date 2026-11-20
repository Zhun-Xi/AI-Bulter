import { create } from "zustand";
import {
  convertTempSession,
  deleteConversation,
  discardTempSession,
  listConversations,
  renameConversation,
  toggleConversationPinned,
} from "@/api/conversation_api";
import type { ConversationSummary } from "@/types/domain";
import { useAppStore, readErrorMessage } from "@/stores/app_store";

interface SessionState {
  conversations: ConversationSummary[];
  query: string;
  is_loading: boolean;
  current_conversation_id: string | null;
  last_error: string | null;
  setQuery: (query: string) => void;
  refresh: (query?: string) => Promise<void>;
  /** 以下操作返回是否成功，调用方据此决定是否提示成功或跳转。 */
  rename: (conversation_id: string, title: string) => Promise<boolean>;
  remove: (conversation_id: string) => Promise<boolean>;
  togglePin: (conversation_id: string) => Promise<boolean>;
  convertTemp: (temp_id: string, title?: string) => Promise<string | null>;
  discardTemp: (temp_id: string) => Promise<boolean>;
  select: (conversation_id: string | null) => void;
}

export const useSessionStore = create<SessionState>()((set, get) => {
  let refresh_token = 0;

  function reportError(error: unknown, fallback: string): void {
    const message = readErrorMessage(error, fallback);
    set({ last_error: message });
    useAppStore.getState().pushToast(message, "error");
  }

  return {
    conversations: [],
    query: "",
    is_loading: false,
    current_conversation_id: null,
    last_error: null,
    setQuery: (query) => {
      set({ query });
    },
    refresh: async (query) => {
      const token = (refresh_token += 1);
      const next_query = query ?? get().query;
      set({ is_loading: true, last_error: null, query: next_query });
      try {
        const keyword = next_query.trim();
        const conversations = await listConversations(keyword || undefined);
        if (token !== refresh_token) {
          return;
        }
        set({ conversations, is_loading: false });
      } catch (error) {
        if (token !== refresh_token) {
          return;
        }
        set({ is_loading: false });
        reportError(error, "加载会话列表失败");
      }
    },
    rename: async (conversation_id, title) => {
      try {
        await renameConversation(conversation_id, title);
        await get().refresh();
        return true;
      } catch (error) {
        reportError(error, "重命名会话失败");
        return false;
      }
    },
    remove: async (conversation_id) => {
      try {
        await deleteConversation(conversation_id);
        if (get().current_conversation_id === conversation_id) {
          set({ current_conversation_id: null });
        }
        await get().refresh();
        return true;
      } catch (error) {
        reportError(error, "删除会话失败");
        return false;
      }
    },
    togglePin: async (conversation_id) => {
      try {
        await toggleConversationPinned(conversation_id);
        await get().refresh();
        return true;
      } catch (error) {
        reportError(error, "更新置顶状态失败");
        return false;
      }
    },
    convertTemp: async (temp_id, title) => {
      try {
        const snapshot = await convertTempSession(temp_id, title);
        set({ current_conversation_id: snapshot.conversation.id });
        await get().refresh();
        return snapshot.conversation.id;
      } catch (error) {
        reportError(error, "转为正式会话失败");
        return null;
      }
    },
    discardTemp: async (temp_id) => {
      try {
        await discardTempSession(temp_id);
        if (get().current_conversation_id === temp_id) {
          set({ current_conversation_id: null });
        }
        await get().refresh();
        return true;
      } catch (error) {
        reportError(error, "丢弃临时会话失败");
        return false;
      }
    },
    select: (conversation_id) => {
      set({ current_conversation_id: conversation_id });
    },
  };
});
