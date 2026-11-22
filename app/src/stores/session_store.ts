import { create } from "zustand";
import {
  convertTempSession,
  deleteConversation,
  discardTempSession,
  getConversation,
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

  /**
   * 删除会话是显式停止入口：先停止其后台生成，再等流式节点落成终态，
   * 避免删除与生成收尾竞争。最多等约 3 秒，超时仍继续删除，
   * 由后端互斥校验返回与现状一致的错误。
   */
  async function stopGenerationAndWait(conversation_id: string): Promise<void> {
    const { stopGenerationForConversation } = await import("@/stores/chat_store");
    const stopped = await stopGenerationForConversation(conversation_id);
    if (!stopped) {
      return;
    }
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
      try {
        const snapshot = await getConversation(conversation_id);
        if (!snapshot.nodes.some((node) => node.status === "streaming")) {
          return;
        }
      } catch {
        // 会话已不存在（如临时会话被并发丢弃），直接交给后续删除流程。
        return;
      }
    }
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
        // 删除即显式停止：后台生成中的会话先停止并等待收尾，再删除。
        await stopGenerationAndWait(conversation_id);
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
        // 临时会话没有后端删除保护，丢弃前必须显式停止并等待收尾。
        await stopGenerationAndWait(temp_id);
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
