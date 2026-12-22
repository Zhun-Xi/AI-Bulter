import { generateId } from "@/shared/lib/id";
import type {
  ActiveGeneration,
  ChatStreamEvent,
  ConversationFolder,
  ConversationNode,
  ConversationSummary,
  McpServerView,
  MemoryHistoryEntry,
  MemoryRecord,
  MemorySettings,
  MemoryStatus,
  ModelConfigView,
  ModelReasoningDialect,
  ModelReasoningEffort,
  ModelSetting,
  ScheduleRecord,
  ToolApprovalDecision,
  ToolApprovalRequest,
} from "@/types/domain";

export const MOCK_STORAGE_KEY = "ai-bulter:mock:v1";
export const DEFAULT_CONVERSATION_TITLE = "新会话";
export const TEMP_ID_PREFIX = "tmp_";
export const BUILTIN_ECHO_SERVER_ID = "builtin-echo";
export const BUILTIN_ECHO_SERVER_NAME = "内置 Echo（联调）";
export const BUILTIN_MEMORY_SERVER_ID = "builtin-memory";
export const BUILTIN_MEMORY_SERVER_NAME = "内置记忆库";
export const BUILTIN_SCHEDULE_SERVER_ID = "builtin-schedule";
export const BUILTIN_SCHEDULE_SERVER_NAME = "内置日程";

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

type MockToolApprovalPolicy = "allow" | "deny";

/** 原始依据记录；mock 只保存提示词摘要与文件元数据，不落真实文件。 */
export interface MockMemoryEvidence {
  id: string;
  dir: string;
  promptHash: string;
  promptExcerpt: string;
  prompt: string;
  files: { name: string; hash: string; size: number }[];
  status: MemoryStatus;
  createdAt: number;
  updatedAt: number;
}

export interface MockMemoryEvidenceLink {
  memoryId: string;
  evidenceId: string;
  usedFiles: string[];
  createdAt: number;
}

export interface MockMemoryEvidenceCleanup {
  id: string;
  evidenceId: string;
  status: "pending" | "deleted" | "archived";
  createdAt: number;
  resolvedAt: number | null;
}

interface MockDatabase {
  version: 4;
  conversations: MockConversationRecord[];
  folders: ConversationFolder[];
  model_configs: ModelConfigView[];
  mcp_servers: McpServerView[];
  tool_approval_rules: Record<string, MockToolApprovalPolicy>;
  schedules: ScheduleRecord[];
  memories: MemoryRecord[];
  memory_evidence: MockMemoryEvidence[];
  memory_evidence_link: MockMemoryEvidenceLink[];
  memory_history: MemoryHistoryEntry[];
  memory_evidence_cleanup: MockMemoryEvidenceCleanup[];
  memory_settings: MemorySettings;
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

/** 迁移预置的内置 Echo：与后端 `0003_agent_core.sql` 保持一致，默认停用。 */
export function createBuiltinEchoServer(now = Date.now()): McpServerView {
  return {
    id: BUILTIN_ECHO_SERVER_ID,
    name: BUILTIN_ECHO_SERVER_NAME,
    transport: { kind: "builtin", provider: "echo" },
    enabled: false,
    isBuiltin: true,
    createdAt: now,
    updatedAt: now,
    serverName: null,
    toolLoading: "eager",
    toolTimeoutMs: null,
    startupTimeoutMs: null,
  };
}

/** 与后端 `0009_memory.sql` 一致：内置记忆库随迁移预置且默认启用。 */
export function createBuiltinMemoryServer(now = Date.now()): McpServerView {
  return {
    id: BUILTIN_MEMORY_SERVER_ID,
    name: BUILTIN_MEMORY_SERVER_NAME,
    transport: { kind: "builtin", provider: "memory" },
    enabled: true,
    isBuiltin: true,
    createdAt: now,
    updatedAt: now,
    serverName: null,
    toolLoading: "eager",
    toolTimeoutMs: null,
    startupTimeoutMs: null,
  };
}

/** 与后端 `0012_schedule.sql` 一致：内置日程随迁移预置且默认启用。 */
export function createBuiltinScheduleServer(now = Date.now()): McpServerView {
  return {
    id: BUILTIN_SCHEDULE_SERVER_ID,
    name: BUILTIN_SCHEDULE_SERVER_NAME,
    transport: { kind: "builtin", provider: "schedule" },
    enabled: true,
    isBuiltin: true,
    createdAt: now,
    updatedAt: now,
    serverName: null,
    toolLoading: "eager",
    toolTimeoutMs: null,
    startupTimeoutMs: null,
  };
}

/** `delete_memory` 强制逐次审批，不预置规则。 */
const BUILTIN_MEMORY_ALLOW_TOOLS = [
  "search_memory",
  "list_memories",
  "search_evidence",
  "add_memory",
  "update_memory",
] as const;

/** 补齐 5 条默认放行规则；已有规则（含用户改成的 deny）保持不变。 */
function ensureBuiltinMemoryApprovalRules(
  rules: Record<string, MockToolApprovalPolicy>,
): boolean {
  let changed = false;
  for (const tool of BUILTIN_MEMORY_ALLOW_TOOLS) {
    const key = `${BUILTIN_MEMORY_SERVER_ID}__${tool}`;
    if (!(key in rules)) {
      rules[key] = "allow";
      changed = true;
    }
  }
  return changed;
}

/** `delete_schedule` 强制逐次审批，不预置规则；与后端 `0012_schedule.sql` 一致。 */
const BUILTIN_SCHEDULE_ALLOW_TOOLS = [
  "search_schedules",
  "list_schedule_occurrences",
  "add_schedule",
  "update_schedule",
  "set_schedule_status",
] as const;

/** 补齐内置日程的 5 条默认放行规则；已有规则保持不变。 */
function ensureBuiltinScheduleApprovalRules(
  rules: Record<string, MockToolApprovalPolicy>,
): boolean {
  let changed = false;
  for (const tool of BUILTIN_SCHEDULE_ALLOW_TOOLS) {
    const key = `${BUILTIN_SCHEDULE_SERVER_ID}__${tool}`;
    if (!(key in rules)) {
      rules[key] = "allow";
      changed = true;
    }
  }
  return changed;
}

function createDefaultMemorySettings(): MemorySettings {
  return { autoRecallEnabled: true, evidencePolicy: "all" };
}

/** v1/v2 数据没有 `evidencePolicy`；读到未知值时退回默认「全存」。 */
function isEvidencePolicy(value: unknown): value is MemorySettings["evidencePolicy"] {
  return value === "all" || value === "none" || value === "ai";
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
    reasoningContent: "",
    status: "complete",
    errorMessage: null,
    origin: "generated",
    copiedFromNodeId: null,
    toolCalls: [],
    attachments: [],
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
      "AI-Bulter 是一个以对话为核心的个人助手：会话以节点树保存，任意一条消息都能编辑或重新生成；内置记忆库可以让 AI 在对话中记住你的偏好与事实，内置日程可以让 AI 直接帮你安排待办、提醒与事件。",
    reasoningContent: "",
    status: "complete",
    errorMessage: null,
    origin: "generated",
    copiedFromNodeId: null,
    toolCalls: [],
    attachments: [],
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
      folderId: null,
    },
    nodes: [question_node, answer_node],
    activeNodeId: answer_node.id,
  };
  refreshConversationSummary(first_conversation);

  const tool_approval_rules: Record<string, MockToolApprovalPolicy> = {};
  ensureBuiltinMemoryApprovalRules(tool_approval_rules);
  ensureBuiltinScheduleApprovalRules(tool_approval_rules);

  return {
    version: 4,
    conversations: [first_conversation],
    folders: [],
    model_configs: [],
    mcp_servers: [
      createBuiltinEchoServer(now),
      createBuiltinMemoryServer(now),
      createBuiltinScheduleServer(now),
    ],
    tool_approval_rules,
    schedules: [],
    memories: [],
    memory_evidence: [],
    memory_evidence_link: [],
    memory_history: [],
    memory_evidence_cleanup: [],
    memory_settings: createDefaultMemorySettings(),
  };
}

function sanitizeApprovalRules(value: unknown): Record<string, MockToolApprovalPolicy> {
  if (!value || typeof value !== "object") {
    return {};
  }
  const rules: Record<string, MockToolApprovalPolicy> = {};
  for (const [key, policy] of Object.entries(value as Record<string, unknown>)) {
    if (policy === "allow" || policy === "deny") {
      rules[key] = policy;
    }
  }
  return rules;
}

/** 模型级推理方言白名单；与 Rust `ALL_DIALECT_IDS` 保持一致。 */
const MOCK_REASONING_DIALECTS: ModelReasoningDialect[] = [
  "none",
  "openai",
  "deepseek",
  "anthropic",
  "gemini",
];

/** 旧数据没有模型级设置时补空对象；只保留当前模型列表内的合法条目。 */
function sanitizeModelSettings(
  value: unknown,
  models: string[],
): Record<string, ModelSetting> {
  if (!value || typeof value !== "object") {
    return {};
  }
  const settings: Record<string, ModelSetting> = {};
  for (const [model, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!models.includes(model) || !raw || typeof raw !== "object") {
      continue;
    }
    const entry = raw as {
      supportsReasoning?: unknown;
      reasoningDialect?: unknown;
      reasoningEffort?: unknown;
      enabled?: unknown;
      contextWindow?: unknown;
      maxOutputTokens?: unknown;
      inputTypes?: unknown;
      capabilities?: unknown;
      reasoningLevels?: unknown;
      reasoningMapping?: unknown;
      temperature?: unknown;
      maxTokens?: unknown;
      reasoningParamName?: unknown;
    };
    const supports_reasoning = entry.supportsReasoning !== false;
    // 档位是自由字符串（含自定义档位），只洗掉非字符串与空白；与后端宽容口径一致。
    const effort =
      typeof entry.reasoningEffort === "string" && entry.reasoningEffort.trim() !== ""
        ? (entry.reasoningEffort.trim().toLowerCase() as ModelReasoningEffort)
        : null;
    // 推理方言随模型走；旧数据缺省 none（不发任何思考字段）。
    const dialect =
      typeof entry.reasoningDialect === "string" &&
      MOCK_REASONING_DIALECTS.includes(entry.reasoningDialect as never)
        ? (entry.reasoningDialect as ModelReasoningDialect)
        : "none";
    settings[model] = {
      supportsReasoning: supports_reasoning,
      reasoningDialect: dialect,
      reasoningEffort: supports_reasoning ? effort : null,
      enabled: entry.enabled !== false,
      contextWindow: typeof entry.contextWindow === "number" ? entry.contextWindow : null,
      maxOutputTokens:
        typeof entry.maxOutputTokens === "number" ? entry.maxOutputTokens : null,
      inputTypes: Array.isArray(entry.inputTypes)
        ? (entry.inputTypes.filter((item): item is string => typeof item === "string") as never)
        : ["text"],
      capabilities: Array.isArray(entry.capabilities)
        ? (entry.capabilities.filter((item): item is string => typeof item === "string") as never)
        : [],
      reasoningLevels: Array.isArray(entry.reasoningLevels)
        ? (entry.reasoningLevels.filter((item): item is string => typeof item === "string") as never)
        : [],
      reasoningMapping:
        entry.reasoningMapping && typeof entry.reasoningMapping === "object"
          ? (entry.reasoningMapping as Record<string, unknown>)
          : null,
      temperature:
        typeof entry.temperature === "number" && Number.isFinite(entry.temperature)
          ? entry.temperature
          : null,
      maxTokens:
        typeof entry.maxTokens === "number" && entry.maxTokens > 0
          ? entry.maxTokens
          : null,
      reasoningParamName:
        typeof entry.reasoningParamName === "string" && entry.reasoningParamName.trim()
          ? entry.reasoningParamName.trim()
          : null,
    };
  }
  return settings;
}

/** v1 没有记忆字段；v2 也补齐可能缺失的可选字段。 */
function normalizeMemoryRecord(record: MemoryRecord): MemoryRecord {
  return {
    ...record,
    sourceConversationId: record.sourceConversationId ?? null,
    sourceConversationTitle: record.sourceConversationTitle ?? null,
    sourceNodeId: record.sourceNodeId ?? null,
    sourceExcerpt: record.sourceExcerpt ?? null,
    evidence: Array.isArray(record.evidence) ? record.evidence : [],
  };
}

function readStoredDatabase(): MockDatabase | null {
  try {
    const raw = window.localStorage.getItem(MOCK_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<MockDatabase>;
    const raw_version = (parsed as { version?: unknown }).version;
    if (
      (raw_version !== 1 && raw_version !== 2 && raw_version !== 3 && raw_version !== 4) ||
      !Array.isArray(parsed.conversations) ||
      !Array.isArray(parsed.model_configs)
    ) {
      return null;
    }
    const model_configs: ModelConfigView[] = parsed.model_configs.map((config) => {
      const models =
        Array.isArray(config.models) && config.models.length > 0
          ? config.models
          : [config.model];
      return {
        ...config,
        models,
        modelSettings: sanitizeModelSettings(config.modelSettings, models),
        extraParams: Array.isArray(config.extraParams) ? config.extraParams : [],
      };
    });
    const model_configs_need_defaults = parsed.model_configs.some(
      (config) =>
        !Array.isArray(config.models) ||
        config.models.length === 0 ||
        !config.modelSettings ||
        typeof config.modelSettings !== "object" ||
        !Array.isArray(config.extraParams),
    );
    const memory_fields_present =
      Array.isArray(parsed.memories) &&
      Array.isArray(parsed.memory_evidence) &&
      Array.isArray(parsed.memory_evidence_link) &&
      Array.isArray(parsed.memory_history) &&
      Array.isArray(parsed.memory_evidence_cleanup) &&
      Boolean(parsed.memory_settings) &&
      typeof parsed.memory_settings?.autoRecallEnabled === "boolean" &&
      isEvidencePolicy(parsed.memory_settings?.evidencePolicy);
    const needs_defaults =
      raw_version !== 4 ||
      !memory_fields_present ||
      !Array.isArray(parsed.schedules) ||
      !Array.isArray(parsed.mcp_servers) ||
      !parsed.tool_approval_rules ||
      model_configs_need_defaults;
    const conversations = parsed.conversations.map((record) => ({
      ...record,
      summary: { ...record.summary, folderId: record.summary.folderId ?? null },
      nodes: record.nodes.map((node) => ({
        ...node,
        reasoningContent:
          typeof node.reasoningContent === "string" ? node.reasoningContent : "",
        attachments: Array.isArray(node.attachments) ? node.attachments : [],
      })),
    }));
    const memory_settings: MemorySettings = {
      autoRecallEnabled:
        typeof parsed.memory_settings?.autoRecallEnabled === "boolean"
          ? parsed.memory_settings.autoRecallEnabled
          : true,
      evidencePolicy: isEvidencePolicy(parsed.memory_settings?.evidencePolicy)
        ? parsed.memory_settings.evidencePolicy
        : "all",
    };
    const database: MockDatabase = {
      version: 4,
      conversations,
      folders: Array.isArray(parsed.folders) ? parsed.folders : [],
      model_configs,
      mcp_servers: Array.isArray(parsed.mcp_servers) ? parsed.mcp_servers : [],
      tool_approval_rules: sanitizeApprovalRules(parsed.tool_approval_rules),
      schedules: Array.isArray(parsed.schedules) ? parsed.schedules : [],
      memories: (Array.isArray(parsed.memories) ? parsed.memories : []).map(
        normalizeMemoryRecord,
      ),
      memory_evidence: Array.isArray(parsed.memory_evidence) ? parsed.memory_evidence : [],
      memory_evidence_link: Array.isArray(parsed.memory_evidence_link)
        ? parsed.memory_evidence_link
        : [],
      memory_history: Array.isArray(parsed.memory_history) ? parsed.memory_history : [],
      memory_evidence_cleanup: Array.isArray(parsed.memory_evidence_cleanup)
        ? parsed.memory_evidence_cleanup
        : [],
      memory_settings,
    };
    if (needs_defaults) {
      // v1 数据补齐记忆集合与默认设置后立即写回；不丢已有会话与配置。
      writeStoredDatabase(database);
    }
    return database;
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
 * 载入本地数据时做五件事：
 * 1. 丢弃没有任何节点的空会话（空会话不应落库）；
 * 2. 把上次刷新/关闭时残留的流式节点标记为中断，工具调用同步标记为取消；
 * 3. 补齐内置 Echo / 内置记忆库 / 内置日程条目，保证任一版本数据都有与后端一致的预置项；
 * 4. 补齐内置记忆库与内置日程的默认放行审批规则（不覆盖用户已有的 deny）；
 * 5. 旧版本数据补齐 schedules 空集合。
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
      const has_unfinished_tool = node.toolCalls.some(
        (call) => call.status === "running" || call.status === "awaiting_approval",
      );
      if (node.status !== "streaming" && !has_unfinished_tool) {
        return node;
      }
      changed = true;
      return {
        ...node,
        status: node.status === "streaming" ? "interrupted" : node.status,
        toolCalls: node.toolCalls.map((call) =>
          call.status === "running" || call.status === "awaiting_approval"
            ? { ...call, status: "cancelled", finishedAt: call.finishedAt ?? Date.now() }
            : call,
        ),
      };
    });
    record.summary = {
      ...record.summary,
      hasMessages: record.nodes.length > 0,
      folderId: record.summary.folderId ?? null,
    };
  }

  let mcp_servers = database.mcp_servers;
  if (!mcp_servers.some((server) => server.id === BUILTIN_ECHO_SERVER_ID)) {
    mcp_servers = [createBuiltinEchoServer(), ...mcp_servers];
    changed = true;
  }
  if (!mcp_servers.some((server) => server.id === BUILTIN_MEMORY_SERVER_ID)) {
    mcp_servers = [...mcp_servers, createBuiltinMemoryServer()];
    changed = true;
  }
  if (!mcp_servers.some((server) => server.id === BUILTIN_SCHEDULE_SERVER_ID)) {
    mcp_servers = [...mcp_servers, createBuiltinScheduleServer()];
    changed = true;
  }
  if (ensureBuiltinMemoryApprovalRules(database.tool_approval_rules)) {
    changed = true;
  }
  if (ensureBuiltinScheduleApprovalRules(database.tool_approval_rules)) {
    changed = true;
  }
  if (!Array.isArray(database.schedules)) {
    changed = true;
  }

  if (changed) {
    const repaired: MockDatabase = {
      ...database,
      conversations,
      mcp_servers,
      schedules: Array.isArray(database.schedules) ? database.schedules : [],
    };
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

/** 与桌面端 `list_active_generations` 一致：一次返回全部在跑的生成。 */
export function listMockActiveGenerations(): ActiveGeneration[] {
  return Array.from(active_generations.entries()).map(([request_id, task]) => ({
    conversationId: task.conversationId,
    requestId: request_id,
  }));
}

interface MockApprovalWaiter {
  request: ToolApprovalRequest;
  wake: (decision: ToolApprovalDecision) => void;
}

/** 已解决键的保留上限：仅用于把「重复决策」与「从未存在」区分开。 */
const RESOLVED_APPROVAL_LIMIT = 512;
const pending_approvals = new Map<string, MockApprovalWaiter>();
const resolved_approval_keys = new Set<string>();

function buildApprovalKey(request_id: string, tool_call_id: string): string {
  return `${request_id}::${tool_call_id}`;
}

/** 登记等待者；key 与后端 `(request_id, tool_call_id)` 一致。 */
export function registerMockApproval(
  request: ToolApprovalRequest,
  wake: (decision: ToolApprovalDecision) => void,
): void {
  pending_approvals.set(buildApprovalKey(request.requestId, request.toolCallId), {
    request,
    wake,
  });
}

/** 停止生成或异常退出时撤销登记；已解决的键不受影响。 */
export function removeMockApproval(request_id: string, tool_call_id: string): void {
  pending_approvals.delete(buildApprovalKey(request_id, tool_call_id));
}

/** 快照恢复：从内存登记中读取该会话的待审批项。 */
export function findMockPendingApproval(conversation_id: string): ToolApprovalRequest | null {
  for (const waiter of pending_approvals.values()) {
    if (waiter.request.conversationId === conversation_id) {
      return { ...waiter.request };
    }
  }
  return null;
}

/**
 * 提交决策：不存在报 `notFound`，重复决策报 `invalidInput`；
 * 返回被唤醒的请求，供调用方在「始终允许」时写规则。
 */
export function resolveMockApproval(
  request_id: string,
  tool_call_id: string,
  decision: ToolApprovalDecision,
): ToolApprovalRequest {
  const key = buildApprovalKey(request_id, tool_call_id);
  const pending = pending_approvals.get(key);
  if (!pending) {
    if (resolved_approval_keys.has(key)) {
      throw createMockError(
        "invalidInput",
        `审批请求 ${request_id}/${tool_call_id} 已处理，不能重复决策`,
      );
    }
    throw createMockError("notFound", `审批请求 ${request_id}/${tool_call_id} 不存在`);
  }
  pending_approvals.delete(key);
  if (resolved_approval_keys.size >= RESOLVED_APPROVAL_LIMIT) {
    resolved_approval_keys.clear();
  }
  resolved_approval_keys.add(key);
  pending.wake(decision);
  return pending.request;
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
