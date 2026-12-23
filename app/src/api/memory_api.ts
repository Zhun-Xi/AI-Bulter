import { invokeCommand } from "@/api/transport";
import type {
  EvidenceCleanupItem,
  MemoryCategory,
  MemoryDetail,
  MemoryEmbeddingSource,
  MemoryEmbeddingStatus,
  MemoryEvidencePolicy,
  MemoryEvidenceUsage,
  MemoryListResult,
  MemoryRecord,
  MemorySearchResult,
  MemorySettings,
  MemorySource,
  MemoryStats,
  MemoryStatus,
  TestMemoryEmbeddingResult,
} from "@/types/domain";

/** 手动新建的结果：`created=false` 表示命中同哈希既有记忆，未新增行。 */
export interface CreateMemoryResult {
  memory: MemoryRecord;
  created: boolean;
  restored: boolean;
  existingCategory: MemoryCategory | null;
  categoryApplied: boolean;
}

/** 删除记忆的结果：`evidenceCleanupPending` 为本次产生的待清理证据 id。 */
export interface DeleteMemoryResult {
  deleted: boolean;
  contentSummary: string;
  evidenceCleanupPending: string[];
}

export type MemoryTimeRange = "all" | "last7" | "last30" | "older";

export interface ListMemoriesParams {
  query?: string | null;
  category?: MemoryCategory | null;
  source?: MemorySource | null;
  status?: MemoryStatus | null;
  timeRange?: MemoryTimeRange | null;
  limit?: number | null;
  offset?: number | null;
}

export interface SearchMemoriesParams {
  query: string;
  category?: MemoryCategory | null;
  source?: MemorySource | null;
  status?: MemoryStatus | null;
  limit?: number | null;
}

export interface UpdateMemoryParams {
  memoryId: string;
  content?: string | null;
  category?: MemoryCategory | null;
}

export interface SaveMemorySettingsParams {
  autoRecallEnabled?: boolean | null;
  evidencePolicy?: MemoryEvidencePolicy | null;
}

export type EvidenceCleanupAction = "delete" | "archive";

/** 空串与纯空白按未传处理，与后端 `Option<String>` 归一化保持一致。 */
function normalizeOptionalText(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

export function listMemories(params: ListMemoriesParams = {}): Promise<MemoryListResult> {
  return invokeCommand<MemoryListResult>("list_memories", {
    query: normalizeOptionalText(params.query),
    category: normalizeOptionalText(params.category),
    source: normalizeOptionalText(params.source),
    status: normalizeOptionalText(params.status),
    timeRange: normalizeOptionalText(params.timeRange),
    limit: params.limit ?? null,
    offset: params.offset ?? null,
  });
}

export function searchMemories(params: SearchMemoriesParams): Promise<MemorySearchResult> {
  return invokeCommand<MemorySearchResult>("search_memories", {
    query: params.query,
    category: normalizeOptionalText(params.category),
    source: normalizeOptionalText(params.source),
    status: normalizeOptionalText(params.status),
    limit: params.limit ?? null,
  });
}

export function getMemory(memory_id: string): Promise<MemoryDetail> {
  return invokeCommand<MemoryDetail>("get_memory", { memoryId: memory_id });
}

export function createMemory(
  content: string,
  category?: MemoryCategory | null,
): Promise<CreateMemoryResult> {
  return invokeCommand<CreateMemoryResult>("create_memory", {
    content,
    category: normalizeOptionalText(category),
  });
}

export function updateMemory(params: UpdateMemoryParams): Promise<MemoryRecord> {
  return invokeCommand<MemoryRecord>("update_memory", {
    memoryId: params.memoryId,
    content: normalizeOptionalText(params.content),
    category: normalizeOptionalText(params.category),
  });
}

export function setMemoryStatus(
  memory_id: string,
  status: MemoryStatus,
): Promise<MemoryRecord> {
  return invokeCommand<MemoryRecord>("set_memory_status", {
    memoryId: memory_id,
    status,
  });
}

export function deleteMemory(memory_id: string): Promise<DeleteMemoryResult> {
  return invokeCommand<DeleteMemoryResult>("delete_memory", { memoryId: memory_id });
}

export function getMemoryStats(): Promise<MemoryStats> {
  return invokeCommand<MemoryStats>("get_memory_stats");
}

export function getMemoryEvidenceUsage(): Promise<MemoryEvidenceUsage> {
  return invokeCommand<MemoryEvidenceUsage>("get_memory_evidence_usage");
}

export function getMemorySettings(): Promise<MemorySettings> {
  return invokeCommand<MemorySettings>("get_memory_settings");
}

export function saveMemorySettings(
  params: SaveMemorySettingsParams = {},
): Promise<MemorySettings> {
  return invokeCommand<MemorySettings>("save_memory_settings", {
    autoRecallEnabled: params.autoRecallEnabled ?? null,
    evidencePolicy: params.evidencePolicy ?? null,
  });
}

export interface SaveMemoryEmbeddingConfigParams {
  source: MemoryEmbeddingSource;
  modelConfigId?: string | null;
  model?: string | null;
}

export function getMemoryEmbeddingStatus(): Promise<MemoryEmbeddingStatus> {
  return invokeCommand<MemoryEmbeddingStatus>("get_memory_embedding_status");
}

export function loadMemoryEmbedding(): Promise<MemoryEmbeddingStatus> {
  return invokeCommand<MemoryEmbeddingStatus>("load_memory_embedding");
}

export function saveMemoryEmbeddingConfig(
  params: SaveMemoryEmbeddingConfigParams,
): Promise<MemoryEmbeddingStatus> {
  return invokeCommand<MemoryEmbeddingStatus>("save_memory_embedding_config", {
    source: params.source,
    modelConfigId: normalizeOptionalText(params.modelConfigId),
    model: normalizeOptionalText(params.model),
  });
}

export function testMemoryEmbedding(
  params: SaveMemoryEmbeddingConfigParams,
): Promise<TestMemoryEmbeddingResult> {
  return invokeCommand<TestMemoryEmbeddingResult>("test_memory_embedding", {
    source: params.source,
    modelConfigId: normalizeOptionalText(params.modelConfigId),
    model: normalizeOptionalText(params.model),
  });
}

export function rebuildMemoryEmbeddings(force = false): Promise<MemoryEmbeddingStatus> {
  return invokeCommand<MemoryEmbeddingStatus>("rebuild_memory_embeddings", { force });
}

/**
 * 从压缩包或目录导入向量模型（离线场景：从电脑拷贝到手机）。
 *
 * `source_path` 可以是 zip 文件，或包含 5 个模型文件的目录。
 */
export function importMemoryEmbedding(source_path: string): Promise<MemoryEmbeddingStatus> {
  return invokeCommand<MemoryEmbeddingStatus>("import_memory_embedding", {
    sourcePath: source_path,
  });
}

export type MemoryModelSourceKind = "zip" | "folder";

/** Android 原生文件选择桥回传的一次结果；取消时 path 与 error 均为 null。 */
interface ModelPickPayload {
  kind: MemoryModelSourceKind;
  path: string | null;
  error: string | null;
}

interface ModelImportBridge {
  pick(kind: MemoryModelSourceKind): void;
}

declare global {
  interface Window {
    aiBulterModelImport?: ModelImportBridge;
    __aiBulterModelPicked?: (payload: ModelPickPayload) => void;
  }
}

/** 原生选择到结果回传的最长等待；用户长时间不选就按取消处理。 */
const MODEL_PICK_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * 弹出系统选择器选择向量模型来源（zip 压缩包或整个模型文件夹）。
 *
 * - Android：系统选择器只给 content:// URI，Rust 读不了；走原生桥，
 *   由 MainActivity 把内容复制到缓存目录后回传真实路径。
 * - 桌面：直接用 plugin-dialog；zip 用文件选择，文件夹用目录选择。
 *
 * 返回选中的绝对路径；用户取消时返回 null。
 */
export async function pickMemoryModelSource(
  kind: MemoryModelSourceKind,
): Promise<string | null> {
  if (typeof window.aiBulterModelImport?.pick === "function") {
    return pickWithNativeBridge(kind);
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const selected = await open({
    multiple: false,
    directory: kind === "folder",
    filters:
      kind === "zip"
        ? [{ name: "向量模型压缩包", extensions: ["zip"] }]
        : undefined,
  });
  return typeof selected === "string" && selected.trim() ? selected : null;
}

/** 原生桥是一次性回调：拿到结果或超时后立即解绑。 */
function pickWithNativeBridge(kind: MemoryModelSourceKind): Promise<string | null> {
  return new Promise((resolve, reject) => {
    let is_settled = false;
    const finish = (action: () => void): void => {
      if (is_settled) {
        return;
      }
      is_settled = true;
      window.clearTimeout(timer);
      delete window.__aiBulterModelPicked;
      action();
    };
    const timer = window.setTimeout(
      () => finish(() => resolve(null)),
      MODEL_PICK_TIMEOUT_MS,
    );
    window.__aiBulterModelPicked = (payload) => {
      finish(() => {
        if (payload.error) {
          reject(new Error(payload.error));
          return;
        }
        resolve(payload.path);
      });
    };
    window.aiBulterModelImport?.pick(kind);
  });
}

export function openEvidenceFolder(evidence_id: string): Promise<void> {
  return invokeCommand<void>("open_evidence_folder", { evidenceId: evidence_id });
}

export function listPendingEvidenceCleanups(): Promise<EvidenceCleanupItem[]> {
  return invokeCommand<EvidenceCleanupItem[]>("list_pending_evidence_cleanups");
}

export function resolveEvidenceCleanup(
  cleanup_id: string,
  action: EvidenceCleanupAction,
): Promise<void> {
  return invokeCommand<void>("resolve_evidence_cleanup", {
    cleanupId: cleanup_id,
    action,
  });
}
