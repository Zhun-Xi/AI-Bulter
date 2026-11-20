import { generateId } from "@/shared/lib/id";
import type {
  ChatStreamEvent,
  ConversationNode,
  ConversationSummary,
  ModelConfigView,
} from "@/types/domain";

export const MOCK_STORAGE_KEY = "ai-bulter:mock:v1";
export const DEFAULT_CONVERSATION_TITLE = "新会话";
export const TEMP_ID_PREFIX = "tmp_";

export type MockArgs = Record<string, unknown>;
export type MockHandler = (args: MockArgs) => unknown;

export interface MockErrorPayload {
  code: string;
  message: string;
}

/** mock 的事件通道，形态与 Tauri `Channel` 一致。 */
export interface MockEventChannel {
  onmessage: (event: ChatStreamEvent) => void;
}

export interface MockConversationRecord {
  summary: ConversationSummary;
  nodes: ConversationNode[];
  activeNodeId: string | null;
}

interface MockDatabase {
  version: 1;
  conversations: MockConversationRecord[];
  model_configs: ModelConfigView[];
}

export function createMockError(code: string, message: string): MockErrorPayload {
  return { code, message };
}

export function readString(args: MockArgs, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw createMockError("invalidInput", `缺少参数 ${key}`);
  }
  return value;
}

export function readOptionalString(args: MockArgs, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" ? value : undefined;
}

export function readEventChannel(args: MockArgs): MockEventChannel {
  const value = args.onEvent;
  if (!value || typeof value !== "object") {
    throw createMockError("internalError", "缺少事件通道");
  }
  const candidate = value as { onmessage?: unknown };
  if (typeof candidate.onmessage !== "function") {
    throw createMockError("internalError", "事件通道缺少 onmessage");
  }
  return value as MockEventChannel;
}

export function emitEvent(channel: MockEventChannel, event: ChatStreamEvent): void {
  channel.onmessage(event);
}

export function shortenPreview(text: string): string {
  const flattened = text.split(/\s+/).filter(Boolean).join(" ");
  const chars = Array.from(flattened);
  if (chars.length <= 80) {
    return flattened;
  }
  return `${chars.slice(0, 80).join("")}…`;
}

let database_cache: MockDatabase | null = null;

function buildSeedDatabase(): MockDatabase {
  const now = Date.now();
  const first_created_at = now - 2 * 60 * 60 * 1000;
  const first_answered_at = first_created_at + 40 * 1000;

  const question_node: ConversationNode = {
    id: generateId(),
    conversationId: "",
    parentId: null,
    role: "user",
    content: "AI-Bulter 这个项目主要做什么？",
    status: "complete",
    errorMessage: null,
    origin: "generated",
    copiedFromNodeId: null,
    toolCalls: [],
    createdAt: first_created_at,
    updatedAt: first_created_at,
    seq: 1,
  };
  const answer_node: ConversationNode = {
    id: generateId(),
    conversationId: "",
    parentId: question_node.id,
    role: "assistant",
    content:
      "AI-Bulter 是一个以对话为核心的个人助手原型：会话以节点树保存，任意一条消息都能编辑、重新生成或分叉；后续阶段会逐步接入记忆库、日程与外部渠道。当前阶段先打磨界面和节点级会话内核。",
    status: "complete",
    errorMessage: null,
    origin: "generated",
    copiedFromNodeId: null,
    toolCalls: [],
    createdAt: first_answered_at,
    updatedAt: first_answered_at,
    seq: 1,
  };

  const first_id = generateId();
  question_node.conversationId = first_id;
  answer_node.conversationId = first_id;
  const first_conversation: MockConversationRecord = {
    summary: {
      id: first_id,
      title: "AI-Bulter 是什么",
      isPinned: true,
      isTemp: false,
      preview: "",
      hasMessages: true,
      lastMessageAt: answer_node.updatedAt,
      createdAt: first_created_at,
      updatedAt: answer_node.updatedAt,
    },
    nodes: [question_node, answer_node],
    activeNodeId: answer_node.id,
  };
  refreshConversationSummary(first_conversation);

  return {
    version: 1,
    conversations: [first_conversation],
    model_configs: [],
  };
}

function readStoredDatabase(): MockDatabase | null {
  try {
    const raw = window.localStorage.getItem(MOCK_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<MockDatabase>;
    if (parsed.version !== 1 || !Array.isArray(parsed.conversations) || !Array.isArray(parsed.model_configs)) {
      return null;
    }
    return parsed as MockDatabase;
  } catch {
    return null;
  }
}

function writeStoredDatabase(database: MockDatabase): void {
  try {
    window.localStorage.setItem(MOCK_STORAGE_KEY, JSON.stringify(database));
  } catch {
    // 浏览器禁用存储时降级为纯内存，不影响预览。
  }
}

function saveMockDatabase(): void {
  if (database_cache) {
    writeStoredDatabase(database_cache);
  }
}

export function loadMockDatabase(): MockDatabase {
  if (database_cache) {
    return database_cache;
  }
  const stored = readStoredDatabase();
  if (stored) {
    database_cache = repairStoredDatabase(stored);
    return database_cache;
  }
  const seeded = buildSeedDatabase();
  database_cache = seeded;
  saveMockDatabase();
  return seeded;
}

/**
 * 载入本地数据时做两件事：
 * 1. 丢弃没有任何节点的空会话（空会话不应落库）；
 * 2. 把上次刷新/关闭时残留的流式节点标记为中断，避免界面卡在“生成中”。
 */
function repairStoredDatabase(database: MockDatabase): MockDatabase {
  let changed = false;
  const conversations = database.conversations.filter((record) => {
    if (record.nodes.length > 0) {
      return true;
    }
    changed = true;
    return false;
  });
  for (const record of conversations) {
    record.nodes = record.nodes.map((node) => {
      if (node.status !== "streaming") {
        return node;
      }
      changed = true;
      return { ...node, status: "interrupted" };
    });
    record.summary = { ...record.summary, hasMessages: record.nodes.length > 0 };
  }
  if (changed) {
    const repaired: MockDatabase = { ...database, conversations };
    writeStoredDatabase(repaired);
    return repaired;
  }
  return database;
}

const temp_sessions = new Map<string, MockConversationRecord>();

export function findTempSession(temp_id: string): MockConversationRecord | undefined {
  return temp_sessions.get(temp_id);
}

export function registerTempSession(record: MockConversationRecord): void {
  temp_sessions.set(record.summary.id, record);
}

export function removeTempSession(temp_id: string): boolean {
  return temp_sessions.delete(temp_id);
}

export function listTempSessionRecords(): MockConversationRecord[] {
  return Array.from(temp_sessions.values());
}

export function findConversationRecord(conversation_id: string): MockConversationRecord {
  if (conversation_id.startsWith(TEMP_ID_PREFIX)) {
    const temp = temp_sessions.get(conversation_id);
    if (!temp) {
      throw createMockError("notFound", `会话 ${conversation_id} 不存在`);
    }
    return temp;
  }
  const record = loadMockDatabase().conversations.find(
    (item) => item.summary.id === conversation_id,
  );
  if (!record) {
    throw createMockError("notFound", `会话 ${conversation_id} 不存在`);
  }
  return record;
}

/** 临时会话只在内存中，不写 localStorage。 */
export function persistConversationRecord(record: MockConversationRecord): void {
  if (record.summary.isTemp) {
    return;
  }
  const database = loadMockDatabase();
  const index = database.conversations.findIndex(
    (item) => item.summary.id === record.summary.id,
  );
  if (index >= 0) {
    database.conversations[index] = record;
  } else {
    database.conversations.push(record);
  }
  saveMockDatabase();
}

export function deletePersistentConversation(conversation_id: string): void {
  const database = loadMockDatabase();
  database.conversations = database.conversations.filter(
    (item) => item.summary.id !== conversation_id,
  );
  saveMockDatabase();
}

/** 依据节点集合刷新会话摘要中的预览、最后消息时间与更新时间。 */
export function refreshConversationSummary(record: MockConversationRecord): void {
  const last_node = record.nodes.reduce<ConversationNode | null>((latest, node) => {
    if (!latest) {
      return node;
    }
    return node.updatedAt > latest.updatedAt ||
      (node.updatedAt === latest.updatedAt && node.seq > latest.seq)
      ? node
      : latest;
  }, null);
  const last_content_node = [...record.nodes]
    .filter((node) => node.content.trim() !== "")
    .sort((left, right) => right.updatedAt - left.updatedAt)[0];

  const last_message_at = last_node ? last_node.updatedAt : record.summary.createdAt;
  record.summary = {
    ...record.summary,
    preview: last_content_node ? shortenPreview(last_content_node.content) : "",
    hasMessages: record.nodes.length > 0,
    lastMessageAt: last_message_at,
    updatedAt: Math.max(record.summary.updatedAt, last_message_at),
  };
}

/** mock 侧的生成任务登记：与后端 registry 一样按会话互斥。 */
const active_generations = new Map<
  string,
  { conversationId: string; isStopped: boolean }
>();

export interface MockGenerationHandle {
  isStopped: boolean;
}

export function registerMockGeneration(
  request_id: string,
  conversation_id: string,
): MockGenerationHandle {
  if (active_generations.has(request_id)) {
    throw createMockError("invalidInput", `请求 ${request_id} 已存在进行中的生成`);
  }
  for (const task of active_generations.values()) {
    if (task.conversationId === conversation_id) {
      throw createMockError("generationInProgress", "当前会话正在生成回复，无法执行该操作");
    }
  }
  const task = { conversationId: conversation_id, isStopped: false };
  active_generations.set(request_id, task);
  return task;
}

export function removeMockGeneration(request_id: string): void {
  active_generations.delete(request_id);
}

export function requestStopMockGeneration(request_id: string): boolean {
  const task = active_generations.get(request_id);
  if (!task) {
    return false;
  }
  task.isStopped = true;
  return true;
}

export function isMockConversationGenerating(conversation_id: string): boolean {
  for (const task of active_generations.values()) {
    if (task.conversationId === conversation_id) {
      return true;
    }
  }
  return false;
}

export function generateTempId(): string {
  return `${TEMP_ID_PREFIX}${generateId()}`;
}

export function saveMockDatabaseNow(): void {
  saveMockDatabase();
}

export function listAllSummaries(query?: string): ConversationSummary[] {
  const database = loadMockDatabase();
  const keyword = query?.trim().toLocaleLowerCase();
  const records = [...database.conversations, ...listTempSessionRecords()];
  return records
    .filter((record) => record.nodes.length > 0)
    .filter((record) => {
      if (!keyword) {
        return true;
      }
      if (record.summary.title.toLocaleLowerCase().includes(keyword)) {
        return true;
      }
      return record.nodes.some((node) =>
        node.content.toLocaleLowerCase().includes(keyword),
      );
    })
    .map((record) => record.summary)
    .sort((left, right) => {
      if (left.isPinned !== right.isPinned) {
        return left.isPinned ? -1 : 1;
      }
      return right.lastMessageAt - left.lastMessageAt;
    });
}
