import { generateId } from "@/shared/lib/id";
import type {
  EvidenceCleanupItem,
  MemoryCategory,
  MemoryDetail,
  MemoryEmbeddingSource,
  MemoryEmbeddingStatus,
  MemoryEvidenceDetail,
  MemoryEvidenceRef,
  MemoryHistoryEntry,
  MemoryListResult,
  MemoryRecord,
  MemorySearchHit,
  MemorySearchResult,
  MemorySettings,
  MemoryEvidenceUsage,
  MemorySource,
  MemoryStats,
  MemoryStatus,
  TestMemoryEmbeddingResult,
} from "@/types/domain";
import type { CreateMemoryResult } from "@/api/memory_api";
import {
  createMockError,
  loadMockDatabase,
  readOptionalString,
  saveMockDatabaseNow,
} from "./mock_state";
import type { MockArgs, MockHandler } from "./mock_state";

type MockDatabase = ReturnType<typeof loadMockDatabase>;
type MemoryTimeRange = "all" | "last7" | "last30" | "older";
type LinkedEvidence = {
  evidence: MockDatabase["memory_evidence"][number];
  usedFiles: string[];
};

const MEMORY_CATEGORY_SET = new Set<string>([
  "profile",
  "preference",
  "plan",
  "procedure",
  "fact",
  "other",
]);
const MEMORY_SOURCE_SET = new Set<string>(["dialog", "document", "manual", "agent"]);
const CONTENT_MAX_CHARS = 2000;
const SOURCE_EXCERPT_MAX_CHARS = 500;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;
const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 50;
const WEEK_MILLIS = 7 * 24 * 3600 * 1000;
const THIRTY_DAYS_MILLIS = 30 * 24 * 3600 * 1000;

const PREVIEW_EMBEDDING_STATUS: MemoryEmbeddingStatus = {
  state: "ready",
  model: "multilingual-e5-small",
  dim: 384,
  cacheDir: "浏览器预览（子串检索）",
  error: null,
  cacheReady: true,
  phase: "idle",
  filesDone: 5,
  filesTotal: 5,
  downloadedBytes: 0,
  totalBytes: 0,
  currentFile: null,
  percent: 100,
  overallDownloadedBytes: 0,
  overallTotalBytes: 0,
  overallPercent: 100,
  source: "local",
  providerConfigId: null,
  providerName: null,
  localState: "ready",
  localModel: "multilingual-e5-small",
  localDim: 384,
  localError: null,
  mismatchedMemoryCount: 0,
  totalMemoryCount: 0,
  rebuild: {
    state: "idle",
    processed: 0,
    total: 0,
    error: null,
  },
};

/**
 * 预览用的下载状态机。
 *
 * 浏览器里没有真实模型文件，但询问流程需要「未下载 → 下载中 → 就绪」三种态。
 * 默认从未下载开始，点「下载」后按固定步长推进，便于验证角落标识。
 */
type PreviewEmbeddingState = "notLoaded" | "downloading" | "ready";

const PREVIEW_DOWNLOAD_STEPS = 12;
let preview_embedding_state: PreviewEmbeddingState = "notLoaded";
let preview_download_step = 0;
let preview_embedding_source: MemoryEmbeddingSource = "local";
let preview_remote_config_id: string | null = null;
let preview_remote_model: string | null = null;
let preview_remote_dim = 1536;
let preview_mismatched_count = 0;

/** 当前预览状态对应的 DTO。 */
function buildPreviewEmbeddingStatus(): MemoryEmbeddingStatus {
  const database = loadMockDatabase();
  const total_memory_count = database.memories.length;

  let local_part: MemoryEmbeddingStatus;
  if (preview_embedding_state === "ready") {
    local_part = { ...PREVIEW_EMBEDDING_STATUS };
  } else if (preview_embedding_state === "downloading") {
    const percent = Math.min(
      99,
      Math.round((preview_download_step / PREVIEW_DOWNLOAD_STEPS) * 100),
    );
    const total_bytes = 465 * 1024 * 1024;
    const done_bytes = Math.round((total_bytes * percent) / 100);
    local_part = {
      ...PREVIEW_EMBEDDING_STATUS,
      state: "loading",
      localState: "loading",
      cacheReady: false,
      phase: "downloading",
      filesDone: Math.min(4, Math.floor((percent / 100) * 5)),
      filesTotal: 5,
      downloadedBytes: done_bytes,
      totalBytes: total_bytes,
      currentFile: "model.onnx",
      percent,
      overallDownloadedBytes: done_bytes,
      overallTotalBytes: total_bytes,
      overallPercent: percent,
    };
  } else {
    local_part = {
      ...PREVIEW_EMBEDDING_STATUS,
      state: "notLoaded",
      localState: "notLoaded",
      cacheReady: false,
      phase: "idle",
      filesDone: 0,
      filesTotal: 5,
      downloadedBytes: 0,
      totalBytes: 0,
      currentFile: null,
      percent: 0,
      overallDownloadedBytes: 0,
      overallTotalBytes: 0,
      overallPercent: 0,
    };
  }

  local_part.totalMemoryCount = total_memory_count;
  local_part.mismatchedMemoryCount = Math.min(preview_mismatched_count, total_memory_count);

  if (preview_embedding_source === "remote") {
    const provider = preview_remote_config_id
      ? (database.model_configs.find((item) => item.id === preview_remote_config_id) ?? null)
      : null;
    return {
      ...local_part,
      source: "remote",
      providerConfigId: preview_remote_config_id,
      providerName: provider?.name ?? null,
      model: preview_remote_model ?? "",
      dim: preview_remote_dim,
      state: !preview_remote_config_id || !preview_remote_model
        ? "notLoaded"
        : !provider
          ? "failed"
          : "ready",
      error:
        preview_remote_config_id && !provider
          ? "所选服务商已删除，请重新选择记忆模型或切回本地内置模型"
          : null,
    };
  }

  return local_part;
}

/** 推进下载：每次被轮询时进一步，走到末尾即就绪。 */
function advancePreviewDownload(): void {
  if (preview_embedding_state !== "downloading") {
    return;
  }
  preview_download_step += 1;
  if (preview_download_step >= PREVIEW_DOWNLOAD_STEPS) {
    preview_embedding_state = "ready";
    preview_download_step = 0;
  }
}

/** 缺少参数报 invalidInput；空串交给各命令按后端语义校验。 */
function readRequiredText(args: MockArgs, key: string): string {
  const value = args[key];
  if (typeof value !== "string") {
    throw createMockError("invalidInput", `缺少参数 ${key}`);
  }
  return value;
}

function readOptionalNumber(args: MockArgs, key: string): number | null {
  const value = args[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** 与后端 `limit.clamp(1, max)` 一致。 */
function resolveLimit(value: number | null, fallback: number, max: number): number {
  const raw = value ?? fallback;
  return Math.min(Math.max(Math.trunc(raw), 1), max);
}

function normalizeQuery(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function parseOptionalCategory(value: string | undefined): MemoryCategory | null {
  const trimmed = value?.trim();
  if (!trimmed) {
    return null;
  }
  if (!MEMORY_CATEGORY_SET.has(trimmed)) {
    throw createMockError("invalidInput", `无效的记忆分类: ${trimmed}`);
  }
  return trimmed as MemoryCategory;
}

function parseOptionalSource(value: string | undefined): MemorySource | null {
  const trimmed = value?.trim();
  if (!trimmed) {
    return null;
  }
  if (!MEMORY_SOURCE_SET.has(trimmed)) {
    throw createMockError("invalidInput", `无效的记忆来源: ${trimmed}`);
  }
  return trimmed as MemorySource;
}

function parseOptionalStatus(value: string | undefined): MemoryStatus | null {
  const trimmed = value?.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed !== "active" && trimmed !== "archived") {
    throw createMockError("invalidInput", `无效的记忆状态: ${trimmed}`);
  }
  return trimmed;
}

function readStatus(value: string): MemoryStatus {
  const trimmed = value.trim();
  if (!trimmed) {
    throw createMockError("invalidInput", "记忆状态不能为空");
  }
  if (trimmed !== "active" && trimmed !== "archived") {
    throw createMockError("invalidInput", `无效的记忆状态: ${trimmed}`);
  }
  return trimmed;
}

function parseOptionalTimeRange(value: string | undefined): MemoryTimeRange | null {
  const trimmed = value?.trim();
  if (!trimmed) {
    return null;
  }
  if (
    trimmed !== "all" &&
    trimmed !== "last7" &&
    trimmed !== "last30" &&
    trimmed !== "older"
  ) {
    throw createMockError("invalidInput", `无效的时间范围: ${trimmed}`);
  }
  return trimmed;
}

/** 与后端 `normalize_content` 一致：去首尾空白并把连续空白折叠成单个空格。 */
function normalizeContent(value: string): string {
  return value.split(/\s+/).filter(Boolean).join(" ");
}

function validateContent(content: string): void {
  if (content === "") {
    throw createMockError("invalidInput", "记忆内容不能为空");
  }
  if (Array.from(content).length > CONTENT_MAX_CHARS) {
    throw createMockError("invalidInput", `记忆内容不能超过 ${CONTENT_MAX_CHARS} 字符`);
  }
}

function truncateChars(value: string, max_chars: number): string {
  return Array.from(value).slice(0, max_chars).join("");
}

function findMemory(database: MockDatabase, memory_id: string): MemoryRecord {
  const memory = database.memories.find((item) => item.id === memory_id);
  if (!memory) {
    throw createMockError("notFound", `记忆 ${memory_id} 不存在`);
  }
  return memory;
}

/** 证据按 `created_at ASC, id ASC` 排列，与后端查询排序一致。 */
function listLinkedEvidence(
  database: MockDatabase,
  memory_id: string,
): LinkedEvidence[] {
  const entries: LinkedEvidence[] = [];
  for (const link of database.memory_evidence_link) {
    if (link.memoryId !== memory_id) {
      continue;
    }
    const evidence = database.memory_evidence.find(
      (item) => item.id === link.evidenceId,
    );
    if (!evidence) {
      continue;
    }
    entries.push({ evidence, usedFiles: link.usedFiles });
  }
  entries.sort(
    (left, right) =>
      left.evidence.createdAt - right.evidence.createdAt ||
      left.evidence.id.localeCompare(right.evidence.id),
  );
  return entries;
}

function buildEvidenceRefs(
  database: MockDatabase,
  memory_id: string,
): MemoryEvidenceRef[] {
  return listLinkedEvidence(database, memory_id).map(({ evidence, usedFiles }) => ({
    evidenceId: evidence.id,
    dir: evidence.dir,
    promptExcerpt: evidence.promptExcerpt,
    files: usedFiles,
    status: evidence.status,
    createdAt: evidence.createdAt,
  }));
}

function buildEvidenceDetails(
  database: MockDatabase,
  memory_id: string,
): MemoryEvidenceDetail[] {
  return listLinkedEvidence(database, memory_id).map(({ evidence, usedFiles }) => ({
    evidenceId: evidence.id,
    dir: evidence.dir,
    promptExcerpt: evidence.promptExcerpt,
    files: usedFiles,
    status: evidence.status,
    createdAt: evidence.createdAt,
    userPrompt: evidence.prompt || evidence.promptExcerpt,
  }));
}

/** 组装对外 MemoryRecord：证据走关联表，会话标题按当前会话名解析（与后端 JOIN 一致）。 */
function buildRecord(database: MockDatabase, memory: MemoryRecord): MemoryRecord {
  const conversation = memory.sourceConversationId
    ? database.conversations.find(
        (record) => record.summary.id === memory.sourceConversationId,
      )
    : undefined;
  return {
    ...memory,
    sourceConversationTitle: conversation?.summary.title ?? null,
    evidence: buildEvidenceRefs(database, memory.id),
  };
}

function resolveTimeRangeBounds(
  time_range: MemoryTimeRange | null,
  now: number,
): { updated_after: number | null; updated_before: number | null } {
  if (time_range === "last7") {
    return { updated_after: now - WEEK_MILLIS, updated_before: null };
  }
  if (time_range === "last30") {
    return { updated_after: now - THIRTY_DAYS_MILLIS, updated_before: null };
  }
  if (time_range === "older") {
    return { updated_after: null, updated_before: now - THIRTY_DAYS_MILLIS };
  }
  return { updated_after: null, updated_before: null };
}

function listMemories(args: MockArgs): MemoryListResult {
  const database = loadMockDatabase();
  const query = normalizeQuery(readOptionalString(args, "query"));
  const category = parseOptionalCategory(readOptionalString(args, "category"));
  const source = parseOptionalSource(readOptionalString(args, "source"));
  const status = parseOptionalStatus(readOptionalString(args, "status"));
  const time_range = parseOptionalTimeRange(readOptionalString(args, "timeRange"));
  const limit = resolveLimit(
    readOptionalNumber(args, "limit"),
    DEFAULT_LIST_LIMIT,
    MAX_LIST_LIMIT,
  );
  const offset = Math.max(0, Math.trunc(readOptionalNumber(args, "offset") ?? 0));
  const keyword = query?.toLocaleLowerCase();
  const { updated_after, updated_before } = resolveTimeRangeBounds(time_range, Date.now());

  const filtered = database.memories.filter((memory) => {
    if (keyword) {
      const content_hit = memory.content.toLocaleLowerCase().includes(keyword);
      const excerpt_hit = (memory.sourceExcerpt ?? "")
        .toLocaleLowerCase()
        .includes(keyword);
      if (!content_hit && !excerpt_hit) {
        return false;
      }
    }
    if (category && memory.category !== category) {
      return false;
    }
    if (source && memory.source !== source) {
      return false;
    }
    if (status && memory.status !== status) {
      return false;
    }
    if (updated_after !== null && memory.updatedAt < updated_after) {
      return false;
    }
    if (updated_before !== null && memory.updatedAt > updated_before) {
      return false;
    }
    return true;
  });
  filtered.sort(
    (left, right) =>
      right.updatedAt - left.updatedAt || left.id.localeCompare(right.id),
  );

  return {
    items: filtered
      .slice(offset, offset + limit)
      .map((memory) => buildRecord(database, memory)),
    total: filtered.length,
  };
}

function searchMemories(args: MockArgs): MemorySearchResult {
  const database = loadMockDatabase();
  const keyword = readRequiredText(args, "query").trim();
  if (!keyword) {
    throw createMockError("invalidInput", "搜索关键词不能为空");
  }
  const lower_keyword = keyword.toLocaleLowerCase();
  const category = parseOptionalCategory(readOptionalString(args, "category"));
  const source = parseOptionalSource(readOptionalString(args, "source"));
  const status = parseOptionalStatus(readOptionalString(args, "status"));
  const limit = resolveLimit(
    readOptionalNumber(args, "limit"),
    DEFAULT_SEARCH_LIMIT,
    MAX_SEARCH_LIMIT,
  );
  // 与后端一致：只有 status=archived 时同时包含归档；其余情况只看活跃。
  const include_archived = status === "archived";

  const hits: MemorySearchHit[] = [];
  for (const memory of database.memories) {
    if (!include_archived && memory.status !== "active") {
      continue;
    }
    if (category && memory.category !== category) {
      continue;
    }
    if (source && memory.source !== source) {
      continue;
    }
    const content_hit = memory.content.toLocaleLowerCase().includes(lower_keyword);
    const excerpt_hit = (memory.sourceExcerpt ?? "")
      .toLocaleLowerCase()
      .includes(lower_keyword);
    if (!content_hit && !excerpt_hit) {
      continue;
    }
    hits.push({
      memory: buildRecord(database, memory),
      score: content_hit ? 1 : 0.5,
    });
  }
  hits.sort(
    (left, right) =>
      right.score - left.score ||
      right.memory.updatedAt - left.memory.updatedAt ||
      left.memory.id.localeCompare(right.memory.id),
  );
  return { items: hits.slice(0, limit), total: hits.length };
}

function getMemory(args: MockArgs): MemoryDetail {
  const database = loadMockDatabase();
  const memory = findMemory(database, readRequiredText(args, "memoryId"));
  const history: MemoryHistoryEntry[] = database.memory_history
    .filter((entry) => entry.memoryId === memory.id)
    .sort(
      (left, right) =>
        left.createdAt - right.createdAt || left.id.localeCompare(right.id),
    );
  return {
    memory: buildRecord(database, memory),
    history,
    evidence: buildEvidenceDetails(database, memory.id),
  };
}

function createMemory(args: MockArgs): CreateMemoryResult {
  const content = normalizeContent(readRequiredText(args, "content"));
  validateContent(content);
  const category = parseOptionalCategory(readOptionalString(args, "category")) ?? "other";
  const database = loadMockDatabase();
  const existing = database.memories.find((item) => item.content === content);
  const now = Date.now();
  if (existing) {
    // 重复内容复用已有记录：不新增行、不静默改分类；归档的恢复为活跃。
    const restored = existing.status === "archived";
    if (restored) {
      existing.status = "active";
      existing.updatedAt = now;
      database.memory_history.push({
        id: generateId(),
        memoryId: existing.id,
        event: "RESTORE",
        oldContent: existing.content,
        newContent: existing.content,
        source: existing.source,
        createdAt: now,
      });
      saveMockDatabaseNow();
    }
    return {
      memory: buildRecord(database, existing),
      created: false,
      restored,
      existingCategory: existing.category,
      categoryApplied: existing.category === category,
    };
  }

  const memory: MemoryRecord = {
    id: generateId(),
    content,
    category,
    source: "manual",
    sourceConversationId: null,
    sourceConversationTitle: null,
    sourceNodeId: null,
    sourceExcerpt: truncateChars(content, SOURCE_EXCERPT_MAX_CHARS),
    status: "active",
    evidence: [],
    createdAt: now,
    updatedAt: now,
  };
  database.memories.push(memory);
  database.memory_history.push({
    id: generateId(),
    memoryId: memory.id,
    event: "ADD",
    oldContent: null,
    newContent: memory.content,
    source: memory.source,
    createdAt: now,
  });
  saveMockDatabaseNow();
  return {
    memory: buildRecord(database, memory),
    created: true,
    restored: false,
    existingCategory: null,
    categoryApplied: true,
  };
}

function updateMemory(args: MockArgs): MemoryRecord {
  const database = loadMockDatabase();
  const memory = findMemory(database, readRequiredText(args, "memoryId"));
  const raw_content = args.content;
  const content_update =
    typeof raw_content === "string" ? normalizeContent(raw_content) : null;
  if (content_update !== null) {
    validateContent(content_update);
    const duplicated = database.memories.some(
      (item) => item.id !== memory.id && item.content === content_update,
    );
    if (duplicated) {
      throw createMockError("invalidInput", "已存在相同的记忆内容");
    }
  }
  const category_update = parseOptionalCategory(readOptionalString(args, "category"));
  const now = Date.now();
  const old_content = memory.content;
  let changed = false;
  if (content_update !== null) {
    memory.content = content_update;
    changed = true;
  }
  if (category_update !== null) {
    memory.category = category_update;
    changed = true;
  }
  if (changed) {
    memory.updatedAt = now;
  }
  database.memory_history.push({
    id: generateId(),
    memoryId: memory.id,
    event: "UPDATE",
    oldContent: old_content,
    newContent: memory.content,
    source: memory.source,
    createdAt: now,
  });
  saveMockDatabaseNow();
  return buildRecord(database, memory);
}

function setMemoryStatus(args: MockArgs): MemoryRecord {
  const database = loadMockDatabase();
  const memory = findMemory(database, readRequiredText(args, "memoryId"));
  const status = readStatus(readRequiredText(args, "status"));
  const now = Date.now();
  const unchanged = memory.status === status;
  memory.status = status;
  memory.updatedAt = now;
  if (!unchanged) {
    database.memory_history.push({
      id: generateId(),
      memoryId: memory.id,
      event: status === "archived" ? "ARCHIVE" : "RESTORE",
      oldContent: memory.content,
      newContent: memory.content,
      source: memory.source,
      createdAt: now,
    });
  }
  saveMockDatabaseNow();
  return buildRecord(database, memory);
}

function deleteMemory(args: MockArgs): void {
  const database = loadMockDatabase();
  const memory = findMemory(database, readRequiredText(args, "memoryId"));
  const affected_evidence_ids = Array.from(
    new Set(
      database.memory_evidence_link
        .filter((link) => link.memoryId === memory.id)
        .map((link) => link.evidenceId),
    ),
  );
  const now = Date.now();

  database.memories = database.memories.filter((item) => item.id !== memory.id);
  database.memory_evidence_link = database.memory_evidence_link.filter(
    (link) => link.memoryId !== memory.id,
  );
  database.memory_history.push({
    id: generateId(),
    memoryId: memory.id,
    event: "DELETE",
    oldContent: memory.content,
    newContent: null,
    source: memory.source,
    createdAt: now,
  });

  for (const evidence_id of affected_evidence_ids) {
    const still_linked = database.memory_evidence_link.some(
      (link) => link.evidenceId === evidence_id,
    );
    if (still_linked) {
      continue;
    }
    const evidence = database.memory_evidence.find((item) => item.id === evidence_id);
    if (evidence) {
      evidence.status = "archived";
      evidence.updatedAt = now;
    }
    const has_cleanup = database.memory_evidence_cleanup.some(
      (item) => item.evidenceId === evidence_id,
    );
    if (!has_cleanup) {
      database.memory_evidence_cleanup.push({
        id: generateId(),
        evidenceId: evidence_id,
        status: "pending",
        createdAt: now,
        resolvedAt: null,
      });
    }
  }
  saveMockDatabaseNow();
}

/** 浏览器预览不落地真实文件，占用恒为 0。 */
function getMemoryEvidenceUsage(): MemoryEvidenceUsage {
  return { bytes: 0, files: 0, records: 0 };
}

function getMemoryStats(): MemoryStats {
  const memories = loadMockDatabase().memories;
  const week_start = Date.now() - WEEK_MILLIS;
  let active = 0;
  let archived = 0;
  let added_this_week = 0;
  let last_updated_at: number | null = null;
  for (const memory of memories) {
    if (memory.status === "active") {
      active += 1;
    } else {
      archived += 1;
    }
    if (memory.createdAt >= week_start) {
      added_this_week += 1;
    }
    if (last_updated_at === null || memory.updatedAt > last_updated_at) {
      last_updated_at = memory.updatedAt;
    }
  }
  return {
    total: memories.length,
    active,
    archived,
    addedThisWeek: added_this_week,
    lastUpdatedAt: last_updated_at,
  };
}

function getMemorySettings(): MemorySettings {
  const settings = loadMockDatabase().memory_settings;
  return {
    autoRecallEnabled: settings.autoRecallEnabled,
    evidencePolicy: settings.evidencePolicy,
  };
}

function saveMemorySettings(args: MockArgs): MemorySettings {
  const database = loadMockDatabase();
  if (typeof args.autoRecallEnabled === "boolean") {
    database.memory_settings = {
      ...database.memory_settings,
      autoRecallEnabled: args.autoRecallEnabled,
    };
  }
  const policy = readOptionalString(args, "evidencePolicy");
  if (policy !== null) {
    if (policy !== "all" && policy !== "none" && policy !== "ai") {
      throw createMockError("invalidInput", `无效的原始依据策略: ${policy}`);
    }
    database.memory_settings = {
      ...database.memory_settings,
      evidencePolicy: policy,
    };
  }
  saveMockDatabaseNow();
  return {
    autoRecallEnabled: database.memory_settings.autoRecallEnabled,
    evidencePolicy: database.memory_settings.evidencePolicy,
  };
}

function getMemoryEmbeddingStatus(): MemoryEmbeddingStatus {
  // 轮询即推进，模拟真实下载的时间流逝。
  advancePreviewDownload();
  return buildPreviewEmbeddingStatus();
}

/** 预览里的「下载」：启动状态机并立即返回下载中。 */
function startPreviewEmbeddingDownload(): MemoryEmbeddingStatus {
  if (preview_embedding_state === "notLoaded") {
    preview_embedding_state = "downloading";
    preview_download_step = 1;
  }
  return buildPreviewEmbeddingStatus();
}

function savePreviewEmbeddingConfig(args: MockArgs): MemoryEmbeddingStatus {
  const source = readRequiredText(args, "source").trim();
  if (source !== "local" && source !== "remote") {
    throw createMockError("invalidInput", `无效的记忆模型来源：${source}`);
  }
  const database = loadMockDatabase();
  const prev_key =
    preview_embedding_source === "local"
      ? "local"
      : `${preview_remote_config_id ?? ""}:${preview_remote_model ?? ""}`;
  if (source === "remote") {
    const config_id = readOptionalString(args, "modelConfigId");
    const model = readOptionalString(args, "model");
    if (!config_id || !model) {
      throw createMockError("invalidInput", "请选择服务商和词嵌入模型");
    }
    const provider = database.model_configs.find((item) => item.id === config_id);
    if (!provider) {
      throw createMockError("notFound", `模型服务商 ${config_id} 不存在`);
    }
    preview_embedding_source = "remote";
    preview_remote_config_id = config_id;
    preview_remote_model = model;
    preview_remote_dim = model.includes("large") ? 3072 : model.includes("bge") ? 1024 : 1536;
  } else {
    preview_embedding_source = "local";
  }
  const next_key =
    preview_embedding_source === "local"
      ? "local"
      : `${preview_remote_config_id ?? ""}:${preview_remote_model ?? ""}`;
  if (prev_key !== next_key && database.memories.length > 0) {
    preview_mismatched_count = database.memories.length;
  }
  return buildPreviewEmbeddingStatus();
}

function testPreviewMemoryEmbedding(args: MockArgs): TestMemoryEmbeddingResult {
  const source = readRequiredText(args, "source").trim();
  if (source === "local") {
    return {
      ok: preview_embedding_state === "ready",
      message: preview_embedding_state === "ready" ? "本地向量模型可用" : "本地向量模型尚未加载",
      latencyMs: 12,
      dim: preview_embedding_state === "ready" ? 384 : null,
    };
  }
  const model = readOptionalString(args, "model") ?? preview_remote_model ?? "text-embedding-3-small";
  const dim = model.includes("large") ? 3072 : model.includes("bge") ? 1024 : 1536;
  return {
    ok: true,
    message: `词嵌入接口可用（${dim} 维）`,
    latencyMs: 142,
    dim,
  };
}

function rebuildPreviewMemoryEmbeddings(): MemoryEmbeddingStatus {
  const database = loadMockDatabase();
  preview_mismatched_count = 0;
  const status = buildPreviewEmbeddingStatus();
  return {
    ...status,
    rebuild: {
      state: "completed",
      processed: database.memories.length,
      total: database.memories.length,
      error: null,
    },
  };
}

function listPendingEvidenceCleanups(): EvidenceCleanupItem[] {
  const database = loadMockDatabase();
  return database.memory_evidence_cleanup
    .filter((cleanup) => cleanup.status === "pending")
    .sort(
      (left, right) =>
        left.createdAt - right.createdAt || left.id.localeCompare(right.id),
    )
    .map((cleanup) => {
      const evidence = database.memory_evidence.find(
        (item) => item.id === cleanup.evidenceId,
      );
      return {
        id: cleanup.id,
        evidenceId: cleanup.evidenceId,
        promptExcerpt: evidence?.promptExcerpt ?? "原始依据已不存在",
        fileNames: evidence ? evidence.files.map((file) => file.name) : [],
        memoryCount: 0,
        createdAt: cleanup.createdAt,
      };
    });
}

function resolveEvidenceCleanup(args: MockArgs): void {
  const database = loadMockDatabase();
  const cleanup_id = readRequiredText(args, "cleanupId");
  const action = readRequiredText(args, "action").trim();
  if (action !== "delete" && action !== "archive") {
    throw createMockError("invalidInput", "清理动作只能是 delete 或 archive");
  }
  const cleanup = database.memory_evidence_cleanup.find(
    (item) => item.id === cleanup_id,
  );
  if (!cleanup) {
    throw createMockError("notFound", `证据清理项 ${cleanup_id} 不存在`);
  }
  if (cleanup.status !== "pending") {
    throw createMockError("invalidInput", "该证据清理项已处理");
  }
  const now = Date.now();
  if (action === "delete") {
    const remaining = database.memory_evidence_link.filter(
      (link) => link.evidenceId === cleanup.evidenceId,
    ).length;
    if (remaining !== 0) {
      throw createMockError(
        "invalidInput",
        `证据记录仍被 ${remaining} 条记忆引用，无法删除`,
      );
    }
    database.memory_evidence = database.memory_evidence.filter(
      (item) => item.id !== cleanup.evidenceId,
    );
    database.memory_evidence_link = database.memory_evidence_link.filter(
      (link) => link.evidenceId !== cleanup.evidenceId,
    );
    cleanup.status = "deleted";
    cleanup.resolvedAt = now;
  } else {
    const evidence = database.memory_evidence.find(
      (item) => item.id === cleanup.evidenceId,
    );
    if (evidence) {
      evidence.status = "archived";
      evidence.updatedAt = now;
    }
    cleanup.status = "archived";
    cleanup.resolvedAt = now;
  }
  saveMockDatabaseNow();
}

function openEvidenceFolder(): void {
  throw createMockError("invalidInput", "浏览器预览不支持打开原始依据文件夹");
}

export const memory_command_handlers: Record<string, MockHandler> = {
  list_memories: (args) => listMemories(args),
  search_memories: (args) => searchMemories(args),
  get_memory: (args) => getMemory(args),
  create_memory: (args) => createMemory(args),
  update_memory: (args) => updateMemory(args),
  set_memory_status: (args) => setMemoryStatus(args),
  delete_memory: (args) => {
    deleteMemory(args);
    return undefined;
  },
  get_memory_stats: () => getMemoryStats(),
  get_memory_evidence_usage: () => getMemoryEvidenceUsage(),
  get_memory_settings: () => getMemorySettings(),
  save_memory_settings: (args) => saveMemorySettings(args),
  get_memory_embedding_status: () => getMemoryEmbeddingStatus(),
  load_memory_embedding: () => startPreviewEmbeddingDownload(),
  save_memory_embedding_config: (args) => savePreviewEmbeddingConfig(args),
  test_memory_embedding: (args) => testPreviewMemoryEmbedding(args),
  rebuild_memory_embeddings: () => rebuildPreviewMemoryEmbeddings(),
  open_evidence_folder: () => openEvidenceFolder(),
  list_pending_evidence_cleanups: () => listPendingEvidenceCleanups(),
  resolve_evidence_cleanup: (args) => {
    resolveEvidenceCleanup(args);
    return undefined;
  },
};
