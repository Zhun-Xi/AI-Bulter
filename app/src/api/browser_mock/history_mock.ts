import { buildActivePath } from "@/shared/lib/branch";
import type {
  ConversationNode,
  HistoryCursor,
  HistoryPage,
  HistoryRound,
  ListHistoryRoundsParams,
} from "@/types/domain";
import {
  HISTORY_INDEX_VERSION,
  HISTORY_INDEX_VERSION_KEY,
  TEMP_ID_PREFIX,
  createMockError,
  loadMockDatabase,
  saveMockDatabaseNow,
} from "./mock_state";
import type {
  MockArgs,
  MockConversationRecord,
  MockHandler,
  MockHistoryRoundLink,
} from "./mock_state";

const DEFAULT_HISTORY_LIMIT = 30;
const MAX_HISTORY_LIMIT = 100;

function compareKeys(
  left: { sortAt: number; userNodeId: string },
  right: { sortAt: number; userNodeId: string },
): number {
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

function buildLinksForRecord(record: MockConversationRecord): MockHistoryRoundLink[] {
  if (record.summary.isTemp || record.summary.id.startsWith(TEMP_ID_PREFIX)) {
    return [];
  }
  const path = buildActivePath(record.nodes, record.activeNodeId);
  return path
    .filter((node) => node.role === "user")
    .map((node) => ({
      userNodeId: node.id,
      conversationId: record.summary.id,
      sortAt: node.createdAt,
    }));
}

/** 首次加载/版本升级时按全部非临时会话的活跃分支回填索引。 */
export function ensureHistoryIndexBootstrapped(): void {
  const database = loadMockDatabase();
  if (database.app_settings[HISTORY_INDEX_VERSION_KEY] === HISTORY_INDEX_VERSION) {
    return;
  }
  const links: MockHistoryRoundLink[] = [];
  for (const record of database.conversations) {
    if (record.summary.isTemp) {
      continue;
    }
    links.push(...buildLinksForRecord(record));
  }
  database.history_round_links = links;
  database.app_settings = {
    ...database.app_settings,
    [HISTORY_INDEX_VERSION_KEY]: HISTORY_INDEX_VERSION,
  };
  saveMockDatabaseNow();
}

/** 按当前活跃分支重建单个会话的链接；临时会话不进入索引。 */
export function reconcileHistoryConversation(conversation_id: string): void {
  const database = loadMockDatabase();
  const record = database.conversations.find(
    (item) => item.summary.id === conversation_id,
  );
  const next_links = record ? buildLinksForRecord(record) : [];
  const others = database.history_round_links.filter(
    (link) => link.conversationId !== conversation_id,
  );
  const merged = [...others, ...next_links];
  if (JSON.stringify(merged) !== JSON.stringify(database.history_round_links)) {
    database.history_round_links = merged;
    saveMockDatabaseNow();
  }
}

export function removeHistoryConversationLinks(conversation_id: string): void {
  const database = loadMockDatabase();
  const next_links = database.history_round_links.filter(
    (link) => link.conversationId !== conversation_id,
  );
  if (next_links.length !== database.history_round_links.length) {
    database.history_round_links = next_links;
    saveMockDatabaseNow();
  }
}

function parseParams(args: MockArgs): ListHistoryRoundsParams {
  const raw =
    args.params && typeof args.params === "object"
      ? (args.params as Record<string, unknown>)
      : args;
  const direction =
    raw.direction === "newer" ? "newer" : raw.direction === "older" ? "older" : null;
  if (!direction) {
    throw createMockError("invalidInput", "direction 必须为 older 或 newer");
  }
  let limit = DEFAULT_HISTORY_LIMIT;
  if (raw.limit !== undefined && raw.limit !== null) {
    if (
      typeof raw.limit !== "number" ||
      !Number.isInteger(raw.limit) ||
      raw.limit < 1
    ) {
      throw createMockError("invalidInput", "limit 必须为正整数");
    }
    limit = Math.min(raw.limit, MAX_HISTORY_LIMIT);
  }
  let cursor: HistoryCursor | null = null;
  if (raw.cursor !== undefined && raw.cursor !== null) {
    if (typeof raw.cursor !== "object") {
      throw createMockError("invalidInput", "cursor 格式非法");
    }
    const candidate = raw.cursor as { sortAt?: unknown; userNodeId?: unknown };
    if (
      typeof candidate.sortAt !== "number" ||
      typeof candidate.userNodeId !== "string"
    ) {
      throw createMockError("invalidInput", "cursor 格式非法");
    }
    cursor = { sortAt: candidate.sortAt, userNodeId: candidate.userNodeId };
  }
  return { direction, limit, cursor };
}

function buildRound(
  record: MockConversationRecord,
  link: MockHistoryRoundLink,
): HistoryRound | null {
  if (record.summary.isTemp) {
    return null;
  }
  const path = buildActivePath(record.nodes, record.activeNodeId);
  const user_index = path.findIndex(
    (node) => node.id === link.userNodeId && node.role === "user",
  );
  if (user_index < 0) {
    // 链接不在活跃路径上：跳过（与后端自愈跳过一致）。
    return null;
  }
  const nodes: ConversationNode[] = [];
  for (let index = user_index; index < path.length; index += 1) {
    if (index > user_index && path[index].role === "user") {
      break;
    }
    nodes.push(path[index]);
  }
  return {
    userNodeId: link.userNodeId,
    conversationId: link.conversationId,
    title: record.summary.title,
    sortAt: link.sortAt,
    nodes,
  };
}

function listHistoryRounds(params: ListHistoryRoundsParams): HistoryPage {
  ensureHistoryIndexBootstrapped();
  const database = loadMockDatabase();
  const links = [...database.history_round_links].sort(compareKeys);
  const limit = params.limit ?? DEFAULT_HISTORY_LIMIT;
  const cursor = params.cursor ?? null;

  let page_links: MockHistoryRoundLink[];
  if (params.direction === "older") {
    if (!cursor) {
      page_links = links.slice(-limit);
    } else {
      const earlier = links.filter((link) => compareKeys(link, cursor) < 0);
      page_links = earlier.slice(-limit);
    }
  } else {
    if (!cursor) {
      throw createMockError("invalidInput", "newer 分页需要提供 cursor");
    }
    const later = links.filter((link) => compareKeys(link, cursor) > 0);
    page_links = later.slice(0, limit);
  }

  const conversation_map = new Map(
    database.conversations.map((record) => [record.summary.id, record]),
  );
  const rounds: HistoryRound[] = [];
  for (const link of page_links) {
    const record = conversation_map.get(link.conversationId);
    if (!record) {
      continue;
    }
    const round = buildRound(record, link);
    if (round) {
      rounds.push(round);
    }
  }

  const oldest = rounds[0] ?? null;
  const newest = rounds.length > 0 ? rounds[rounds.length - 1] : null;
  const hasMoreOlder = oldest
    ? links.some((link) => compareKeys(link, oldest) < 0)
    : cursor
      ? links.some((link) => compareKeys(link, cursor) < 0)
      : false;
  const hasMoreNewer = newest
    ? links.some((link) => compareKeys(link, newest) > 0)
    : cursor
      ? links.some((link) => compareKeys(link, cursor) > 0)
      : false;

  return {
    rounds,
    hasMoreOlder,
    hasMoreNewer,
    olderCursor: oldest
      ? { sortAt: oldest.sortAt, userNodeId: oldest.userNodeId }
      : null,
    newerCursor: newest
      ? { sortAt: newest.sortAt, userNodeId: newest.userNodeId }
      : null,
  };
}

export const history_command_handlers: Record<string, MockHandler> = {
  list_history_rounds: (args) => listHistoryRounds(parseParams(args)),
};
