import { create } from "zustand";
import { getConversation } from "@/api/conversation_api";
import { listHistoryRounds } from "@/api/history_api";
import { readErrorMessage, useAppStore } from "@/stores/app_store";
import type {
  ConversationSnapshot,
  HistoryCursor,
  HistoryPage,
  HistoryRound,
} from "@/types/domain";
import { buildActivePath } from "@/shared/lib/branch";

const DEFAULT_PAGE_LIMIT = 30;

export interface HistoryState {
  rounds: HistoryRound[];
  /** 各会话最新快照：用于分支信息、删除后代计数、历史内审批卡与刷新。 */
  snapshots: Record<string, ConversationSnapshot>;
  has_more_older: boolean;
  has_more_newer: boolean;
  older_cursor: HistoryCursor | null;
  newer_cursor: HistoryCursor | null;
  is_loading_initial: boolean;
  is_loading_older: boolean;
  is_refreshing: boolean;
  is_loaded_once: boolean;
  error: string | null;
  /** 本次历史访问绑定的会话；null 表示未绑定，发送时按 20 分钟防抖复用最近会话或新建。 */
  bound_conversation_id: string | null;
  /** 递增请求：历史列表应滚到底部（用户发送消息后）。 */
  scroll_to_bottom_nonce: number;
  load_initial: () => Promise<void>;
  load_older: () => Promise<void>;
  load_newer: () => Promise<void>;
  refresh_conversation: (conversation_id: string) => Promise<boolean>;
  set_bound_conversation: (conversation_id: string | null) => void;
  request_scroll_to_bottom: () => void;
}

export function compareHistoryRounds(left: HistoryRound, right: HistoryRound): number {
  if (left.sortAt !== right.sortAt) {
    return left.sortAt - right.sortAt;
  }
  if (left.userNodeId < right.userNodeId) {
    return -1;
  }
  if (left.userNodeId > right.userNodeId) {
    return 1;
  }
  return 0;
}

function sortRounds(rounds: HistoryRound[]): HistoryRound[] {
  return [...rounds].sort(compareHistoryRounds);
}

function cursorOf(round: HistoryRound): HistoryCursor {
  return { sortAt: round.sortAt, userNodeId: round.userNodeId };
}

/** 按活跃分支重建单个会话的全部轮次（仅来自会话源数据，不复制正文）。 */
export function buildRoundsFromSnapshot(
  snapshot: ConversationSnapshot,
): HistoryRound[] {
  const path = buildActivePath(snapshot.nodes, snapshot.activeNodeId);
  const rounds: HistoryRound[] = [];
  for (let index = 0; index < path.length; index += 1) {
    const user_node = path[index];
    if (user_node.role !== "user") {
      continue;
    }
    const nodes = [user_node];
    for (let cursor = index + 1; cursor < path.length; cursor += 1) {
      if (path[cursor].role === "user") {
        break;
      }
      nodes.push(path[cursor]);
    }
    rounds.push({
      userNodeId: user_node.id,
      conversationId: snapshot.conversation.id,
      title: snapshot.conversation.title,
      sortAt: user_node.createdAt,
      nodes,
    });
  }
  return rounds;
}

async function fetchSnapshots(
  conversation_ids: string[],
): Promise<Record<string, ConversationSnapshot>> {
  const unique_ids = Array.from(new Set(conversation_ids));
  const entries = await Promise.all(
    unique_ids.map(async (conversation_id) => {
      try {
        const snapshot = await getConversation(conversation_id);
        return [conversation_id, snapshot] as const;
      } catch {
        return null;
      }
    }),
  );
  const next: Record<string, ConversationSnapshot> = {};
  for (const entry of entries) {
    if (entry) {
      next[entry[0]] = entry[1];
    }
  }
  return next;
}

function mergeRounds(
  existing: HistoryRound[],
  incoming: HistoryRound[],
  mode: "prepend" | "append" | "replace",
): HistoryRound[] {
  if (mode === "replace") {
    return sortRounds(incoming);
  }
  if (mode === "prepend") {
    const seen = new Set(existing.map((round) => round.userNodeId));
    const fresh = incoming.filter((round) => !seen.has(round.userNodeId));
    return sortRounds([...fresh, ...existing]);
  }
  const seen = new Set(existing.map((round) => round.userNodeId));
  const fresh = incoming.filter((round) => !seen.has(round.userNodeId));
  return sortRounds([...existing, ...fresh]);
}

export const useHistoryStore = create<HistoryState>()((set, get) => {
  let initial_token = 0;
  let initial_in_flight = false;
  let older_token = 0;
  let newer_token = 0;

  function reportError(error: unknown, fallback: string): string {
    const message = readErrorMessage(error, fallback);
    useAppStore.getState().pushToast(message, "error");
    return message;
  }

  return {
    rounds: [],
    snapshots: {},
    has_more_older: false,
    has_more_newer: false,
    older_cursor: null,
    newer_cursor: null,
    is_loading_initial: false,
    is_loading_older: false,
    is_refreshing: false,
    is_loaded_once: false,
    error: null,
    bound_conversation_id: null,
    scroll_to_bottom_nonce: 0,

    load_initial: async () => {
      if (initial_in_flight) {
        return;
      }
      initial_in_flight = true;
      const token = (initial_token += 1);
      // 已有缓存轮次时走静默刷新：保留列表原地展示，不切成全屏 loading，
      // 否则每次重新进入历史都会先闪一下 spinner 再突然 display 出列表。
      const has_cached = get().rounds.length > 0 && get().is_loaded_once;
      set({
        is_loading_initial: !has_cached,
        error: null,
        is_refreshing: true,
      });
      try {
        const page: HistoryPage = await listHistoryRounds({
          direction: "older",
          cursor: null,
          limit: DEFAULT_PAGE_LIMIT,
        });
        if (token !== initial_token) {
          return;
        }
        const rounds = sortRounds(page.rounds);
        const snapshots = await fetchSnapshots(rounds.map((round) => round.conversationId));
        if (token !== initial_token) {
          return;
        }
        set({
          rounds,
          snapshots,
          has_more_older: page.hasMoreOlder,
          has_more_newer: page.hasMoreNewer,
          older_cursor: page.olderCursor,
          newer_cursor: page.newerCursor,
          is_loading_initial: false,
          is_refreshing: false,
          is_loaded_once: true,
          error: null,
        });
      } catch (error) {
        if (token !== initial_token) {
          return;
        }
        if (has_cached) {
          // 静默刷新失败保留现有列表，只提示错误，不把整页列表替换成错误占位。
          set({
            is_loading_initial: false,
            is_refreshing: false,
            error: null,
          });
          reportError(error, "刷新历史失败");
          return;
        }
        set({
          is_loading_initial: false,
          is_refreshing: false,
          error: readErrorMessage(error, "加载历史会话失败"),
        });
      } finally {
        initial_in_flight = false;
      }
    },

    load_older: async () => {
      const state = get();
      if (
        state.is_loading_older ||
        state.is_loading_initial ||
        !state.has_more_older ||
        !state.older_cursor
      ) {
        return;
      }
      const token = (older_token += 1);
      const cursor = state.older_cursor;
      set({ is_loading_older: true });
      try {
        const page = await listHistoryRounds({
          direction: "older",
          cursor,
          limit: DEFAULT_PAGE_LIMIT,
        });
        if (token !== older_token) {
          return;
        }
        const merged = mergeRounds(get().rounds, page.rounds, "prepend");
        const missing_ids = Array.from(
          new Set(
            page.rounds
              .map((round) => round.conversationId)
              .filter((conversation_id) => !(conversation_id in get().snapshots)),
          ),
        );
        const next_snapshots = missing_ids.length > 0 ? await fetchSnapshots(missing_ids) : {};
        if (token !== older_token) {
          return;
        }
        set({
          rounds: merged,
          snapshots: { ...get().snapshots, ...next_snapshots },
          has_more_older: page.hasMoreOlder,
          older_cursor: page.olderCursor ?? get().older_cursor,
          is_loading_older: false,
        });
      } catch (error) {
        if (token !== older_token) {
          return;
        }
        set({ is_loading_older: false });
        reportError(error, "加载更早历史失败");
      }
    },

    load_newer: async () => {
      const state = get();
      if (state.is_refreshing || !state.newer_cursor || !state.has_more_newer) {
        return;
      }
      const token = (newer_token += 1);
      const cursor = state.newer_cursor;
      set({ is_refreshing: true });
      try {
        const page = await listHistoryRounds({
          direction: "newer",
          cursor,
          limit: DEFAULT_PAGE_LIMIT,
        });
        if (token !== newer_token) {
          return;
        }
        const merged = mergeRounds(get().rounds, page.rounds, "append");
        const missing_ids = Array.from(
          new Set(
            page.rounds
              .map((round) => round.conversationId)
              .filter((conversation_id) => !(conversation_id in get().snapshots)),
          ),
        );
        const next_snapshots = missing_ids.length > 0 ? await fetchSnapshots(missing_ids) : {};
        if (token !== newer_token) {
          return;
        }
        set({
          rounds: merged,
          snapshots: { ...get().snapshots, ...next_snapshots },
          has_more_newer: page.hasMoreNewer,
          newer_cursor: page.newerCursor ?? get().newer_cursor,
          is_refreshing: false,
        });
      } catch (error) {
        if (token !== newer_token) {
          return;
        }
        set({ is_refreshing: false });
        reportError(error, "刷新历史失败");
      }
    },

    refresh_conversation: async (conversation_id) => {
      try {
        const snapshot = await getConversation(conversation_id);
        const rebuilt_all = buildRoundsFromSnapshot(snapshot);
        const state = get();
        const oldest = state.rounds[0] ?? null;
        const rebuilt =
          !oldest || !state.has_more_older
            ? rebuilt_all
            : rebuilt_all.filter((round) => compareHistoryRounds(round, oldest) >= 0);
        const others = state.rounds.filter(
          (round) => round.conversationId !== conversation_id,
        );
        const next_rounds = sortRounds([...others, ...rebuilt]);
        const newest = next_rounds[next_rounds.length - 1] ?? null;
        const previous_newest = state.newer_cursor;
        const next_newest_cursor = newest ? cursorOf(newest) : previous_newest;
        set({
          rounds: next_rounds,
          snapshots: { ...state.snapshots, [conversation_id]: snapshot },
          newer_cursor: next_newest_cursor ?? null,
          has_more_newer:
            previous_newest && next_newest_cursor
              ? previous_newest.sortAt === next_newest_cursor.sortAt &&
                previous_newest.userNodeId === next_newest_cursor.userNodeId
                ? state.has_more_newer
                : false
              : state.has_more_newer,
        });
        return true;
      } catch (error) {
        reportError(error, "刷新会话失败");
        return false;
      }
    },

    set_bound_conversation: (conversation_id) => {
      set({ bound_conversation_id: conversation_id });
    },

    request_scroll_to_bottom: () => {
      set((state) => ({ scroll_to_bottom_nonce: state.scroll_to_bottom_nonce + 1 }));
    },
  };
});
