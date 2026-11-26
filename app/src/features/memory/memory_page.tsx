import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Archive,
  Brain,
  ChevronDown,
  ChevronUp,
  FileText,
  FolderOpen,
  Info,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { PageHeader } from "@/app/page_header";
import { listMcpServers } from "@/api/mcp_api";
import {
  createMemory,
  deleteMemory,
  getMemory,
  getMemoryEmbeddingStatus,
  getMemoryEvidenceUsage,
  getMemorySettings,
  getMemoryStats,
  listMemories,
  listPendingEvidenceCleanups,
  loadMemoryEmbedding,
  openEvidenceFolder,
  saveMemorySettings,
  searchMemories,
  setMemoryStatus,
  updateMemory,
} from "@/api/memory_api";
import type { MemoryTimeRange } from "@/api/memory_api";
import {
  EVIDENCE_CLEANUP_CHANGED_EVENT,
  EVIDENCE_CLEANUP_REFRESH_EVENT,
  requestEvidenceCleanupRefresh,
} from "@/features/memory/evidence_cleanup_dialog";
import type {
  EvidenceCleanupItem,
  MemoryCategory,
  MemoryDetail,
  MemoryEmbeddingStatus,
  MemoryEvidenceDetail,
  MemoryEvidencePolicy,
  MemoryEvidenceUsage,
  MemoryHistoryEvent,
  MemoryRecord,
  MemorySettings,
  MemorySource,
  MemoryStats,
  MemoryStatus,
} from "@/types/domain";
import {
  describeCollapsedStatus,
  describeEmbeddingProgress,
  formatMegabytes,
  progressPercent,
} from "@/shared/lib/embedding_progress";
import { formatRelativeTime } from "@/shared/lib/format_time";
import { useBreakpoint } from "@/shared/lib/use_breakpoint";
import { readErrorMessage, useAppStore } from "@/stores/app_store";
import { cn } from "@/shared/lib/cn";
import { Button } from "@/shared/ui/button";
import { EmptyState } from "@/shared/ui/empty_state";
import { IconButton } from "@/shared/ui/icon_button";
import { Switch } from "@/shared/ui/switch";
import { TextArea } from "@/shared/ui/text_area";
import { TextInput } from "@/shared/ui/text_input";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/shared/ui/dialog";

const DAY_MS = 24 * 60 * 60 * 1000;
const CONTENT_MAX_CHARS = 2000;
const SEARCH_LIMIT = 50;
const LIST_PAGE_SIZE = 50;
const SETTINGS_EXPANDED_STORAGE_KEY = "ai-bulter:memory-settings-expanded";

/** 读取设置区展开偏好；宽屏默认折叠，窄屏默认展开（窄屏本来就是整页滚动）。 */
function readSettingsExpandedPreference(): boolean {
  try {
    const stored = window.localStorage.getItem(SETTINGS_EXPANDED_STORAGE_KEY);
    if (stored === "expanded") {
      return true;
    }
    if (stored === "collapsed") {
      return false;
    }
  } catch {
    // localStorage 不可用时退回默认值。
  }
  return window.innerWidth < 768;
}

function writeSettingsExpandedPreference(expanded: boolean): void {
  try {
    window.localStorage.setItem(
      SETTINGS_EXPANDED_STORAGE_KEY,
      expanded ? "expanded" : "collapsed",
    );
  } catch {
    // 忽略隐私模式下的写入失败。
  }
}

const CATEGORY_LABELS: Record<MemoryCategory, string> = {
  profile: "个人资料",
  preference: "偏好",
  plan: "计划",
  procedure: "流程",
  fact: "事实",
  other: "其他",
};

const SOURCE_LABELS: Record<MemorySource, string> = {
  dialog: "对话",
  document: "文档",
  manual: "手动",
  agent: "AI",
};

const STATUS_LABELS: Record<MemoryStatus, string> = {
  active: "活跃",
  archived: "归档",
};

const HISTORY_EVENT_LABELS: Record<MemoryHistoryEvent, string> = {
  ADD: "新增",
  UPDATE: "更新",
  DELETE: "删除",
  ARCHIVE: "归档",
  RESTORE: "恢复",
};

const EVIDENCE_POLICY_LABELS: Record<MemoryEvidencePolicy, string> = {
  all: "全部保存",
  none: "全部不保存",
  ai: "交给 AI 判断",
};

const EVIDENCE_POLICY_HINTS: Record<MemoryEvidencePolicy, string> = {
  all: "每次 AI 写入记忆都保存当轮用户提示词与被引用的附件，可完整追溯。",
  none: "不保存任何原始依据，只保留记忆本身；目录不会增长。",
  ai: "由 AI 判断当轮提示词是否值得溯源，再决定是否保存。",
};

const EMBEDDING_STATE_LABELS: Record<MemoryEmbeddingStatus["state"], string> = {
  notLoaded: "未加载",
  loading: "加载中",
  ready: "已就绪",
  failed: "加载失败",
};

const CATEGORY_OPTIONS: { value: "all" | MemoryCategory; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "profile", label: "个人资料" },
  { value: "preference", label: "偏好" },
  { value: "plan", label: "计划" },
  { value: "procedure", label: "流程" },
  { value: "fact", label: "事实" },
  { value: "other", label: "其他" },
];

const SOURCE_OPTIONS: { value: "all" | MemorySource; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "dialog", label: "对话" },
  { value: "document", label: "文档" },
  { value: "manual", label: "手动" },
  { value: "agent", label: "AI" },
];

const STATUS_OPTIONS: { value: "all" | MemoryStatus; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "active", label: "活跃" },
  { value: "archived", label: "归档" },
];

const TIME_RANGE_OPTIONS: { value: MemoryTimeRange; label: string }[] = [
  { value: "all", label: "全部时间" },
  { value: "last7", label: "近 7 天" },
  { value: "last30", label: "近 30 天" },
  { value: "older", label: "更早" },
];

const SELECT_CLASS =
  "h-9 min-w-0 max-w-full rounded-control border border-line bg-bg px-2 text-[13px] text-fg transition-[border-color,box-shadow] focus:border-accent/60 focus:outline-none focus:ring-3 focus:ring-accent/10";

type CategoryFilter = "all" | MemoryCategory;
type SourceFilter = "all" | MemorySource;
type StatusFilter = "all" | MemoryStatus;
type EditorMode = "create" | "edit";

/** 新建命中既有记忆时的提示内容；对话框据此渲染常驻说明而非一闪而过的 toast。 */
interface DuplicateNotice {
  memoryId: string;
  /** 既有记录的分类，用于说明「为什么你选的分类没生效」。 */
  existingCategory: MemoryCategory | null;
  /** 用户本次选择的分类。 */
  requestedCategory: MemoryCategory;
  /** 命中时既有记录是否处于归档状态（本次已恢复）。 */
  restored: boolean;
}

interface PromptPreview {
  text: string;
  createdAt: number;
}

function padTwo(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function formatDateTime(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${padTwo(date.getMonth() + 1)}-${padTwo(date.getDate())} ${padTwo(
    date.getHours(),
  )}:${padTwo(date.getMinutes())}`;
}

function countChars(value: string): number {
  return Array.from(value).length;
}

function isWithinTimeRange(timestamp: number, time_range: MemoryTimeRange): boolean {
  if (time_range === "all") {
    return true;
  }
  const age = Date.now() - timestamp;
  if (time_range === "last7") {
    return age <= 7 * DAY_MS;
  }
  if (time_range === "last30") {
    return age <= 30 * DAY_MS;
  }
  return age > 30 * DAY_MS;
}

function getStatusBadgeClass(status: MemoryStatus): string {
  return status === "active"
    ? "rounded-full bg-accent-soft px-2 text-[10.5px] leading-5 text-accent-fg"
    : "rounded-full bg-canvas px-2 text-[10.5px] leading-5 text-muted";
}

export function MemoryPage() {
  const breakpoint = useBreakpoint();
  const navigate = useNavigate();
  const pushToast = useAppStore((state) => state.pushToast);

  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [settings, setSettings] = useState<MemorySettings | null>(null);
  const [is_settings_saving, setSettingsSaving] = useState(false);
  const [embedding, setEmbedding] = useState<MemoryEmbeddingStatus | null>(null);
  const [is_embedding_loading, setEmbeddingLoading] = useState(false);
  const [builtin_memory_enabled, setBuiltinMemoryEnabled] = useState<boolean | null>(null);
  const [pending_cleanups, setPendingCleanups] = useState<EvidenceCleanupItem[]>([]);
  /** 原始依据目录占用；独立命令拉取，不参与 refreshStats 的写入路径。 */
  const [evidence_usage, setEvidenceUsage] = useState<MemoryEvidenceUsage | null>(null);
  // 宽屏下折叠设置区，让列表/详情拿满剩余高度；选择记忆后自动收起。
  const [is_settings_expanded, setSettingsExpanded] = useState<boolean>(
    () => readSettingsExpandedPreference(),
  );

  const [keyword, setKeyword] = useState("");
  const [debounced_keyword, setDebouncedKeyword] = useState("");
  const [category_filter, setCategoryFilter] = useState<CategoryFilter>("all");
  const [source_filter, setSourceFilter] = useState<SourceFilter>("all");
  const [status_filter, setStatusFilter] = useState<StatusFilter>("all");
  const [time_range, setTimeRange] = useState<MemoryTimeRange>("all");
  const [records, setRecords] = useState<MemoryRecord[]>([]);
  const [list_total, setListTotal] = useState(0);
  const [is_list_loading, setListLoading] = useState(true);
  const [is_loading_more, setLoadingMore] = useState(false);
  const [has_more, setHasMore] = useState(false);
  const [list_error, setListError] = useState<string | null>(null);
  const [is_fallback_search, setFallbackSearch] = useState(false);
  const [list_reload_token, setListReloadToken] = useState(0);

  const [selected_id, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<MemoryDetail | null>(null);
  const [is_detail_loading, setDetailLoading] = useState(false);
  const [detail_error, setDetailError] = useState<string | null>(null);
  const [is_status_saving, setStatusSaving] = useState(false);
  const [detail_reload_token, setDetailReloadToken] = useState(0);

  const [editor_mode, setEditorMode] = useState<EditorMode | null>(null);
  const [editing_memory_id, setEditingMemoryId] = useState<string | null>(null);
  const [editor_content, setEditorContent] = useState("");
  const [editor_category, setEditorCategory] = useState<MemoryCategory>("other");
  const [editor_error, setEditorError] = useState<string | null>(null);
  const [is_saving, setSaving] = useState(false);
  /**
   * 新建命中既有记忆时的常驻提示。
   *
   * 之前只靠 3.2 秒 toast，用户没注意到就等于「保存成功但什么都没发生」。
   * 现在把结论留在对话框里，必须由用户显式选择「打开原记录」或「取消」才关闭。
   */
  const [duplicate_notice, setDuplicateNotice] = useState<DuplicateNotice | null>(
    null,
  );

  const [delete_target, setDeleteTarget] = useState<MemoryDetail | null>(null);
  const [is_deleting, setDeleting] = useState(false);
  const [prompt_preview, setPromptPreview] = useState<PromptPreview | null>(null);

  const list_seq_ref = useRef(0);
  const detail_seq_ref = useRef(0);

  const refreshStats = useCallback(async (): Promise<void> => {
    try {
      setStats(await getMemoryStats());
    } catch {
      // 统计失败不阻塞主流程，列表仍可正常使用。
    }
  }, []);

  const refreshEvidenceUsage = useCallback(async (): Promise<void> => {
    try {
      setEvidenceUsage(await getMemoryEvidenceUsage());
    } catch {
      // 占用统计失败不影响主流程，保持上一次结果。
    }
  }, []);

  const refreshPending = useCallback(async (): Promise<void> => {
    try {
      setPendingCleanups(await listPendingEvidenceCleanups());
    } catch {
      // 待处理项读取失败时保持现有横幅不变。
    }
  }, []);

  const refreshEmbedding = useCallback(async (): Promise<void> => {
    try {
      setEmbedding(await getMemoryEmbeddingStatus());
    } catch {
      // 状态读取失败时保留上一次结果。
    }
  }, []);

  // 首次进入：读取统计、设置、向量模型状态与待处理证据。
  useEffect(() => {
    void refreshStats();
    void refreshPending();
    void refreshEmbedding();
    void refreshEvidenceUsage();
    let is_cancelled = false;
    void getMemorySettings()
      .then((value) => {
        if (!is_cancelled) {
          setSettings(value);
        }
      })
      .catch((error: unknown) => {
        if (!is_cancelled) {
          pushToast(readErrorMessage(error, "读取记忆设置失败"), "error");
        }
      });
    return () => {
      is_cancelled = true;
    };
  }, [pushToast, refreshEmbedding, refreshEvidenceUsage, refreshPending, refreshStats]);

  // 读取内置记忆库的启用状态；null 表示仍在读取。
  useEffect(() => {
    let is_cancelled = false;
    void listMcpServers()
      .then((servers) => {
        if (is_cancelled) {
          return;
        }
        const builtin_memory = servers.find((server) => server.id === "builtin-memory");
        setBuiltinMemoryEnabled(builtin_memory ? builtin_memory.enabled : null);
      })
      .catch(() => {
        // 读取失败时保持「读取中」，不阻塞记忆页其他功能。
      });
    return () => {
      is_cancelled = true;
    };
  }, []);

  // 全局证据清理弹窗处理结束后，同步刷新页面横幅数量。
  useEffect(() => {
    const handleRefresh = (): void => {
      void refreshPending();
      void refreshEvidenceUsage();
    };
    window.addEventListener(EVIDENCE_CLEANUP_REFRESH_EVENT, handleRefresh);
    window.addEventListener(EVIDENCE_CLEANUP_CHANGED_EVENT, handleRefresh);
    return () => {
      window.removeEventListener(EVIDENCE_CLEANUP_REFRESH_EVENT, handleRefresh);
      window.removeEventListener(EVIDENCE_CLEANUP_CHANGED_EVENT, handleRefresh);
    };
  }, [refreshEvidenceUsage, refreshPending]);

  // 下载/加载期间轮询状态，实时展示进度；就绪或失败后自动停止。
  useEffect(() => {
    if (!is_embedding_loading && embedding?.state !== "loading") {
      return;
    }
    let is_cancelled = false;
    const timer = window.setInterval(() => {
      void getMemoryEmbeddingStatus()
        .then((status) => {
          if (!is_cancelled) {
            setEmbedding(status);
          }
        })
        .catch(() => {
          // 单次轮询失败不打断当前下载流程。
        });
    }, 1000);
    return () => {
      is_cancelled = true;
      window.clearInterval(timer);
    };
  }, [is_embedding_loading, embedding?.state]);

  // 搜索输入 300ms 防抖。
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedKeyword(keyword), 300);
    return () => window.clearTimeout(timer);
  }, [keyword]);

  // 向量模型进入下载/加载 → 自动展开一次；失败 → 强制展开。
  //
  // 折叠设置区是为了给详情腾高度（P3-1），但首次下载约 5 分钟、失败需要重试入口，
  // 这两类状态必须无条件可见。
  //
  // 关键：自动展开**不能写 localStorage**。用户偏好「折叠」时，若把展开写进偏好，
  // 收纳时读回来又是「展开」，P3-1 的修复就被悄悄抵消了。因此把「自动展开前的偏好」
  // 单独记在 ref 里，收纳时用它恢复。
  const auto_expanded_ref = useRef(false);
  const restore_expanded_ref = useRef<boolean | null>(null);
  const last_embedding_state_ref = useRef<MemoryEmbeddingStatus["state"] | null>(null);

  useEffect(() => {
    if (!embedding) {
      return;
    }
    const previous_state = last_embedding_state_ref.current;
    last_embedding_state_ref.current = embedding.state;

    /** 自动展开：只改运行时状态，把原偏好记进 ref 等收纳时还原。 */
    const expand = (): void => {
      if (restore_expanded_ref.current === null) {
        restore_expanded_ref.current = readSettingsExpandedPreference();
      }
      setSettingsExpanded(true);
    };

    if (embedding.state === "loading" && !auto_expanded_ref.current) {
      auto_expanded_ref.current = true;
      expand();
      return;
    }
    // 失败只在一个状态迁移时展开；用户之后手动收起就尊重其选择，
    // 因为失败卡片本身渲染在折叠体外，收起也不会看不到重试入口。
    if (embedding.state === "failed" && previous_state !== "failed") {
      expand();
    }
  }, [embedding]);

  // 下载/加载结束后恢复用户偏好，避免设置区长期占用详情高度。
  // 失败态不自动收纳：用户需要看到失败原因与重试入口，收起由用户自己决定。
  useEffect(() => {
    if (!embedding || embedding.state === "loading" || embedding.state === "failed") {
      return;
    }
    if (!auto_expanded_ref.current) {
      return;
    }
    auto_expanded_ref.current = false;
    // `restore_expanded_ref` 为 null 说明用户中途手动切过折叠，此时以其偏好为准。
    const preference = restore_expanded_ref.current ?? readSettingsExpandedPreference();
    restore_expanded_ref.current = null;
    setSettingsExpanded(preference);
  }, [embedding]);

  // 列表与搜索：关键字非空走语义搜索，失败降级为关键词检索。
  useEffect(() => {
    const seq = ++list_seq_ref.current;
    let is_cancelled = false;
    const is_stale = (): boolean => is_cancelled || seq !== list_seq_ref.current;

    async function loadRecords(): Promise<void> {
      setListLoading(true);
      setLoadingMore(false);
      setListError(null);
      setHasMore(false);
      const trimmed_keyword = debounced_keyword.trim();
      const category_value = category_filter === "all" ? null : category_filter;
      const source_value = source_filter === "all" ? null : source_filter;
      const status_value = status_filter === "all" ? null : status_filter;

      try {
        if (trimmed_keyword) {
          // 搜索态：语义搜索最多返回 50 条，失败时降级为关键词检索。
          let next_records: MemoryRecord[] = [];
          let next_total = 0;
          let used_fallback = false;
          try {
            const result = await searchMemories({
              query: trimmed_keyword,
              category: category_value,
              source: source_value,
              status: status_value,
              limit: SEARCH_LIMIT,
            });
            if (is_stale()) {
              return;
            }
            next_records = result.items.map((hit) => hit.memory);
            // 后端门控后的真实命中数，不是「返回数组长度」。
            next_total = result.total;
          } catch {
            if (is_stale()) {
              return;
            }
            const result = await listMemories({
              query: trimmed_keyword,
              category: category_value,
              source: source_value,
              status: status_value,
              limit: SEARCH_LIMIT,
            });
            if (is_stale()) {
              return;
            }
            next_records = result.items;
            next_total = result.total;
            used_fallback = true;
          }

          const filtered = next_records.filter(
            (record) =>
              (status_value === null || record.status === status_value) &&
              isWithinTimeRange(record.updatedAt, time_range),
          );
          if (is_stale()) {
            return;
          }
          setRecords(filtered);
          setListTotal(next_total);
          setFallbackSearch(used_fallback);
        } else {
          // 列表态：后端已按状态与时间过滤，首页只取一页。
          const result = await listMemories({
            category: category_value,
            source: source_value,
            status: status_value,
            timeRange: time_range,
            limit: LIST_PAGE_SIZE,
            offset: 0,
          });
          if (is_stale()) {
            return;
          }
          setRecords(result.items);
          setListTotal(result.total);
          setHasMore(result.items.length < result.total);
          setFallbackSearch(false);
        }
      } catch (error) {
        if (is_stale()) {
          return;
        }
        setRecords([]);
        setListTotal(0);
        setHasMore(false);
        setFallbackSearch(false);
        setListError(readErrorMessage(error, "加载记忆失败"));
      } finally {
        if (!is_stale()) {
          setListLoading(false);
        }
      }
    }

    void loadRecords();
    return () => {
      is_cancelled = true;
    };
  }, [
    debounced_keyword,
    category_filter,
    source_filter,
    status_filter,
    time_range,
    list_reload_token,
  ]);

  // 选中记忆后加载详情，递增序号避免旧请求覆盖新结果。
  useEffect(() => {
    if (!selected_id) {
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    const seq = ++detail_seq_ref.current;
    let is_cancelled = false;
    setDetailLoading(true);
    setDetailError(null);
    setDetail(null);
    void getMemory(selected_id)
      .then((value) => {
        if (is_cancelled || seq !== detail_seq_ref.current) {
          return;
        }
        setDetail(value);
      })
      .catch((error: unknown) => {
        if (is_cancelled || seq !== detail_seq_ref.current) {
          return;
        }
        setDetail(null);
        setDetailError(readErrorMessage(error, "加载记忆详情失败"));
      })
      .finally(() => {
        if (!is_cancelled && seq === detail_seq_ref.current) {
          setDetailLoading(false);
        }
      });
    return () => {
      is_cancelled = true;
    };
  }, [selected_id, detail_reload_token]);

  const collapsed_status = describeCollapsedStatus(embedding);

  const has_active_filter =
    keyword.trim().length > 0 ||
    category_filter !== "all" ||
    source_filter !== "all" ||
    status_filter !== "all" ||
    time_range !== "all";
  const is_search_mode = debounced_keyword.trim().length > 0;

  function resetFilters(): void {
    setKeyword("");
    setDebouncedKeyword("");
    setCategoryFilter("all");
    setSourceFilter("all");
    setStatusFilter("all");
    setTimeRange("all");
  }

  /** 折叠状态变更：同时写偏好；选中记忆时自动收起，把高度让给详情。 */
  function toggleSettingsExpanded(): void {
    // 用户手动操作即视为新偏好，自动展开留下的「待恢复」标记作废。
    restore_expanded_ref.current = null;
    auto_expanded_ref.current = false;
    setSettingsExpanded((previous) => {
      const next = !previous;
      writeSettingsExpandedPreference(next);
      return next;
    });
  }

  function selectMemory(memory_id: string): void {
    setSelectedId(memory_id);
    if (window.innerWidth >= 768 && is_settings_expanded) {
      restore_expanded_ref.current = null;
      auto_expanded_ref.current = false;
      setSettingsExpanded(false);
      writeSettingsExpandedPreference(false);
    }
  }

  function reloadList(): void {
    setListReloadToken((value) => value + 1);
  }

  async function handleLoadMore(): Promise<void> {
    if (
      is_loading_more ||
      is_list_loading ||
      !has_more ||
      is_search_mode ||
      records.length === 0
    ) {
      return;
    }
    const seq = list_seq_ref.current;
    const category_value = category_filter === "all" ? null : category_filter;
    const source_value = source_filter === "all" ? null : source_filter;
    const status_value = status_filter === "all" ? null : status_filter;
    setLoadingMore(true);
    try {
      const result = await listMemories({
        category: category_value,
        source: source_value,
        status: status_value,
        timeRange: time_range,
        limit: LIST_PAGE_SIZE,
        offset: records.length,
      });
      if (seq !== list_seq_ref.current) {
        return;
      }
      const next_records = [...records, ...result.items];
      setRecords(next_records);
      setListTotal(result.total);
      setHasMore(next_records.length < result.total);
    } catch (error) {
      if (seq === list_seq_ref.current) {
        pushToast(readErrorMessage(error, "加载更多记忆失败"), "error");
      }
    } finally {
      if (seq === list_seq_ref.current) {
        setLoadingMore(false);
      }
    }
  }

  async function handleLoadEmbedding(): Promise<void> {
    if (is_embedding_loading || embedding?.state === "loading") {
      return;
    }
    setEmbeddingLoading(true);
    try {
      await loadMemoryEmbedding();
      const status = await getMemoryEmbeddingStatus();
      setEmbedding(status);
      if (status.state === "ready") {
        pushToast("向量模型已就绪");
      } else if (status.state === "failed") {
        pushToast(status.error ?? "向量模型加载失败", "error");
      }
    } catch (error) {
      pushToast(readErrorMessage(error, "加载向量模型失败"), "error");
    } finally {
      setEmbeddingLoading(false);
    }
  }

  async function handleToggleAutoRecall(next_enabled: boolean): Promise<void> {
    if (!settings || is_settings_saving) {
      return;
    }
    const previous = settings;
    setSettings({ ...settings, autoRecallEnabled: next_enabled });
    setSettingsSaving(true);
    try {
      const saved = await saveMemorySettings({ autoRecallEnabled: next_enabled });
      setSettings(saved);
      pushToast(saved.autoRecallEnabled ? "已开启自动召回" : "已关闭自动召回");
    } catch (error) {
      setSettings(previous);
      pushToast(readErrorMessage(error, "保存自动召回设置失败"), "error");
    } finally {
      setSettingsSaving(false);
    }
  }

  async function handleChangeEvidencePolicy(
    next_policy: MemoryEvidencePolicy,
  ): Promise<void> {
    if (!settings || is_settings_saving || settings.evidencePolicy === next_policy) {
      return;
    }
    const previous = settings;
    setSettings({ ...settings, evidencePolicy: next_policy });
    setSettingsSaving(true);
    try {
      const saved = await saveMemorySettings({ evidencePolicy: next_policy });
      setSettings(saved);
      pushToast(`原始依据已改为「${EVIDENCE_POLICY_LABELS[next_policy]}」`);
    } catch (error) {
      setSettings(previous);
      pushToast(readErrorMessage(error, "保存原始依据策略失败"), "error");
    } finally {
      setSettingsSaving(false);
    }
  }

  function openCreateDialog(): void {
    setEditorMode("create");
    setEditingMemoryId(null);
    setEditorContent("");
    setEditorCategory("other");
    setEditorError(null);
    setDuplicateNotice(null);
  }

  function openEditDialog(memory: MemoryRecord): void {
    setEditorMode("edit");
    setEditingMemoryId(memory.id);
    setEditorContent(memory.content);
    setEditorCategory(memory.category);
    setEditorError(null);
    setDuplicateNotice(null);
  }

  function closeEditorDialog(): void {
    if (is_saving) {
      return;
    }
    setEditorMode(null);
    setEditingMemoryId(null);
    setEditorError(null);
    setDuplicateNotice(null);
  }

  /** 从重复提示里跳转到既有记录：关闭对话框、选中该条、刷新列表。 */
  function openDuplicateRecord(): void {
    if (!duplicate_notice) {
      return;
    }
    const target_id = duplicate_notice.memoryId;
    setEditorMode(null);
    setEditingMemoryId(null);
    setDuplicateNotice(null);
    setSelectedId(target_id);
    void refreshStats();
    reloadList();
  }

  async function handleSaveEditor(): Promise<void> {
    if (is_saving || !editor_mode) {
      return;
    }
    if (editor_content.trim().length === 0) {
      setEditorError("记忆内容不能为空");
      return;
    }
    if (countChars(editor_content) > CONTENT_MAX_CHARS) {
      setEditorError(`记忆内容不能超过 ${CONTENT_MAX_CHARS} 字符`);
      return;
    }
    setSaving(true);
    setEditorError(null);
    try {
      if (editor_mode === "create") {
        const result = await createMemory(editor_content, editor_category);
        // 命中既有记忆时不关闭对话框：把「内容已存在、分类未变更」写进常驻提示，
        // 由用户显式选择「打开原记录」或「取消」。只靠 toast 会被 3 秒后自动消失。
        if (!result.created) {
          setDuplicateNotice({
            memoryId: result.memory.id,
            existingCategory: result.existingCategory,
            requestedCategory: editor_category,
            restored: result.restored,
          });
          void refreshStats();
          reloadList();
          return;
        }
        pushToast("已创建记忆");
      } else if (editing_memory_id) {
        await updateMemory({
          memoryId: editing_memory_id,
          content: editor_content,
          category: editor_category,
        });
        pushToast("已保存修改");
      }
      setEditorMode(null);
      setEditingMemoryId(null);
      void refreshStats();
      reloadList();
      if (editor_mode === "edit") {
        setDetailReloadToken((value) => value + 1);
      }
    } catch (error) {
      setEditorError(readErrorMessage(error, "保存记忆失败"));
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleStatus(target: MemoryDetail): Promise<void> {
    if (is_status_saving) {
      return;
    }
    const next_status: MemoryStatus =
      target.memory.status === "active" ? "archived" : "active";
    setStatusSaving(true);
    try {
      const updated = await setMemoryStatus(target.memory.id, next_status);
      setDetail((previous) =>
        previous && previous.memory.id === updated.id
          ? { ...previous, memory: updated }
          : previous,
      );
      pushToast(next_status === "archived" ? "记忆已归档" : "记忆已恢复");
      void refreshStats();
      reloadList();
    } catch (error) {
      pushToast(readErrorMessage(error, "更新记忆状态失败"), "error");
    } finally {
      setStatusSaving(false);
    }
  }

  async function handleConfirmDelete(): Promise<void> {
    if (!delete_target || is_deleting) {
      return;
    }
    setDeleting(true);
    try {
      await deleteMemory(delete_target.memory.id);
      pushToast("记忆已删除");
      if (selected_id === delete_target.memory.id) {
        setSelectedId(null);
      }
      setDeleteTarget(null);
      void refreshStats();
      void refreshPending();
      void refreshEvidenceUsage();
      reloadList();
      requestEvidenceCleanupRefresh();
    } catch (error) {
      pushToast(readErrorMessage(error, "删除记忆失败"), "error");
    } finally {
      setDeleting(false);
    }
  }

  async function handleOpenEvidenceFolder(
    evidence: MemoryEvidenceDetail,
  ): Promise<void> {
    try {
      await openEvidenceFolder(evidence.evidenceId);
    } catch (error) {
      pushToast(readErrorMessage(error, "打开证据文件夹失败"), "error");
    }
  }

  function handlePreviewPrompt(evidence: MemoryEvidenceDetail): void {
    setPromptPreview({
      text: evidence.userPrompt,
      createdAt: evidence.createdAt,
    });
  }

  const is_detail_open = breakpoint === "narrow" && selected_id !== null;

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-x-hidden bg-canvas">
      <PageHeader
        title="记忆"
        subtitle="AI 长期记住的关于你的事实与偏好"
        actions={
          <Button
            variant="primary"
            size="sm"
            className="max-md:min-h-11"
            onClick={openCreateDialog}
          >
            <Plus size={14} />
            新建记忆
          </Button>
        }
      />

      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto px-4 py-4 md:overflow-hidden md:px-6">
        {/* 宽屏下把设置区折叠起来，让列表与详情网格拿满剩余高度（避免三层滚动）。 */}
        <button
          type="button"
          aria-expanded={is_settings_expanded}
          onClick={toggleSettingsExpanded}
          className={cn(
            "flex min-h-11 w-full min-w-0 shrink-0 items-center gap-2 rounded-panel border bg-bg px-4 py-2 text-left shadow-card transition-colors hover:bg-canvas",
            collapsed_status?.tone === "danger"
              ? "border-danger/40"
              : "border-line",
          )}
        >
          <Brain
            size={15}
            className={cn(
              "shrink-0",
              collapsed_status?.tone === "danger" ? "text-danger" : "text-muted",
            )}
          />
          <span className="min-w-0 flex-1 text-[13px] text-fg">
            记忆设置
            {/* 折叠态必须在标题栏就能看到下载/失败状态，否则首次使用会像「点了没反应」。 */}
            <span
              className={cn(
                "ml-2 break-words text-[11.5px]",
                collapsed_status?.tone === "danger" ? "text-danger" : "text-muted",
              )}
            >
              {collapsed_status?.text ?? "统计 · 向量模型 · 自动召回 · 原始依据"}
            </span>
          </span>
          {embedding?.state === "loading" ? (
            <span className="shrink-0 rounded-full bg-canvas px-2 text-[10.5px] leading-5 text-muted">
              {progressPercent(embedding)}%
            </span>
          ) : null}
          {is_settings_expanded ? (
            <ChevronUp size={15} className="shrink-0 text-muted" />
          ) : (
            <ChevronDown size={15} className="shrink-0 text-muted" />
          )}
        </button>

        {/* 失败态放在折叠体之外：即使设置区收起，失败原因与重试入口也必须可见。 */}
        {embedding?.state === "failed" ? (
          <div className="flex min-w-0 flex-col gap-2 rounded-panel border border-danger/30 bg-danger/5 p-4">
            <div className="flex min-w-0 items-start gap-2">
              <Info size={15} className="mt-0.5 shrink-0 text-danger" />
              <div className="min-w-0 flex-1">
                <p className="text-[12.5px] font-medium text-danger">
                  向量模型加载失败
                </p>
                {embedding.error ? (
                  <p className="mt-1 break-words text-[11.5px] leading-relaxed text-danger">
                    {embedding.error}
                  </p>
                ) : null}
              </div>
            </div>
            <Button
              size="sm"
              variant="secondary"
              className="max-md:min-h-11 max-md:w-full sm:self-start"
              disabled={is_embedding_loading}
              onClick={() => void handleLoadEmbedding()}
            >
              重试加载
            </Button>
          </div>
        ) : null}

        {is_settings_expanded ? (
          <>
            <StatsStrip stats={stats} />

            {/* 只负责「未加载」提示；失败态统一由折叠体外那张卡片呈现，避免出现两份重试入口。 */}
            {embedding && !is_embedding_loading && embedding.state === "notLoaded" ? (
              <div className="flex min-w-0 flex-col gap-2 rounded-panel border border-accent/20 bg-accent-soft/50 p-4 text-accent-fg">
                <div className="flex min-w-0 items-start gap-2">
                  <Info size={15} className="mt-0.5 shrink-0" />
                  <p className="min-w-0 break-words text-[12.5px] leading-relaxed">
                    {embedding.cacheReady ? (
                      <>
                        本地向量模型{" "}
                        {embedding.model || "multilingual-e5-small"} 已缓存，点一下加载即可，无需重新下载。
                      </>
                    ) : (
                      <>
                        首次使用记忆需要下载约 465MB 的本地向量模型{" "}
                        {embedding.model || "multilingual-e5-small"}，下载完成后可离线使用。也可以先在对话中继续，AI
                        首次写入记忆时会自动下载。
                      </>
                    )}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  className="max-md:min-h-11 max-md:w-full"
                  disabled={is_embedding_loading}
                  onClick={() => void handleLoadEmbedding()}
                >
                  {embedding.cacheReady ? "加载向量模型" : "下载并加载向量模型"}
                </Button>
              </div>
            ) : null}

        <section className="min-w-0 rounded-panel border border-line bg-bg p-4 shadow-card">
          <div className="flex min-w-0 flex-col gap-3 md:flex-row md:items-start md:justify-between">
            <div className="min-w-0 flex-1">
              <h2 className="text-[13px] font-medium text-fg">向量模型</h2>
              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-muted">
                <span className="min-w-0 break-words">{embedding?.model ?? "未知模型"}</span>
                <span>{embedding ? `${embedding.dim} 维` : "—"}</span>
                <span
                  className={cn(
                    "rounded-full px-2 text-[10.5px] leading-5",
                    embedding?.state === "ready" && "bg-accent-soft text-accent-fg",
                    embedding?.state === "failed" && "bg-danger/10 text-danger",
                    (embedding?.state === "notLoaded" || embedding?.state === "loading") &&
                      "bg-canvas text-muted",
                  )}
                >
                  {embedding ? EMBEDDING_STATE_LABELS[embedding.state] : "读取中"}
                </span>
              </div>
              <p className="mt-1 break-all text-[11.5px] text-muted">
                缓存目录：{embedding?.cacheDir ?? "—"}
              </p>
              {embedding?.error ? (
                <p className="mt-1 break-words text-[11.5px] text-danger">
                  失败原因：{embedding.error}
                </p>
              ) : null}
            </div>
            <Button
              size="sm"
              className="max-md:min-h-11 max-md:w-full md:shrink-0"
              disabled={is_embedding_loading || embedding?.state === "loading"}
              onClick={() => void handleLoadEmbedding()}
            >
              {is_embedding_loading || embedding?.state === "loading"
                ? "加载中…"
                : embedding?.state === "ready"
                  ? "重新加载"
                  : embedding?.state === "failed"
                    ? "重试加载"
                    : "加载向量模型"}
            </Button>
          </div>

          {is_embedding_loading || embedding?.state === "loading" ? (
            <div className="mt-3 min-w-0 rounded-card border border-line bg-canvas p-3">
              {/* 状态可能还没轮询回来（刚点加载时 embedding 仍为 null），此时只给一行提示。 */}
              {embedding ? (
                <>
                  <p className="min-w-0 break-words text-[12px] text-fg">
                    {describeEmbeddingProgress(embedding) ?? "正在准备模型文件…"}
                  </p>
                  {embedding.phase !== "loading" ? (
                    <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-line">
                      <div
                        // key 绑定当前文件：跨文件时重新挂载，天然没有过渡滞后。
                        key={embedding.currentFile ?? "idle"}
                        className={cn(
                          "h-full rounded-full bg-accent",
                          progressPercent(embedding) > 0
                            ? "transition-[width] duration-200"
                            : "transition-none",
                        )}
                        style={{ width: `${progressPercent(embedding)}%` }}
                      />
                    </div>
                  ) : null}
                </>
              ) : (
                <p className="min-w-0 break-words text-[12px] text-fg">
                  正在准备模型文件…
                </p>
              )}
            </div>
          ) : null}

          <div className="mt-3 flex min-w-0 flex-wrap items-center justify-between gap-3 border-t border-line/70 pt-3">
            <div className="min-w-0 flex-1">
              <p className="text-[13px] text-fg">自动召回</p>
              <p className="break-words text-[11.5px] text-muted">
                每次请求前按当前消息检索相关记忆，并追加到用户消息末尾。自动召回与内置记忆库开关相互独立：停用记忆库只会移除 AI
                的写入/检索工具，不会停掉这里的召回。
              </p>
            </div>
            <Switch
              checked={settings?.autoRecallEnabled ?? false}
              disabled={!settings || is_settings_saving}
              aria-label="自动召回"
              onCheckedChange={(checked) => void handleToggleAutoRecall(checked)}
            />
          </div>

          <div className="mt-3 min-w-0 border-t border-line/70 pt-3">
            <p className="text-[13px] text-fg">原始依据保存策略</p>
            <p className="mt-1 break-words text-[11.5px] text-muted">
              {settings
                ? EVIDENCE_POLICY_HINTS[settings.evidencePolicy]
                : "正在读取设置…"}
            </p>
            <div
              role="radiogroup"
              aria-label="原始依据保存策略"
              className="mt-2 flex min-w-0 flex-col gap-1.5 sm:flex-row sm:flex-wrap"
            >
              {(Object.keys(EVIDENCE_POLICY_LABELS) as MemoryEvidencePolicy[]).map(
                (policy) => (
                  <button
                    key={policy}
                    type="button"
                    role="radio"
                    aria-checked={settings?.evidencePolicy === policy}
                    disabled={!settings || is_settings_saving}
                    onClick={() => void handleChangeEvidencePolicy(policy)}
                    className={cn(
                      "min-h-11 min-w-0 flex-1 rounded-control border px-3 py-2 text-left text-[12px] transition-colors sm:flex-none",
                      settings?.evidencePolicy === policy
                        ? "border-accent bg-accent-soft text-accent-fg"
                        : "border-line bg-bg text-fg hover:bg-canvas",
                    )}
                  >
                    {EVIDENCE_POLICY_LABELS[policy]}
                  </button>
                ),
              )}
            </div>
            {evidence_usage ? (
              <p className="mt-2 break-words text-[11.5px] text-muted">
                已占用 {formatMegabytes(evidence_usage.bytes)} MB ·{" "}
                {evidence_usage.records} 份原始依据 · {evidence_usage.files} 个文件
                {settings?.evidencePolicy === "none"
                  ? "（当前策略不会继续增长）"
                  : null}
              </p>
            ) : null}
          </div>

          <div className="mt-3 min-w-0 border-t border-line/70 pt-3">
            <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <p className="text-[13px] text-fg">AI 记忆写入</p>
                  <span
                    className={cn(
                      "shrink-0 rounded-full px-2 text-[10.5px] leading-5",
                      builtin_memory_enabled
                        ? "bg-accent-soft text-accent-fg"
                        : "bg-canvas text-muted",
                    )}
                  >
                    {builtin_memory_enabled === null
                      ? "读取中"
                      : builtin_memory_enabled
                        ? "已启用"
                        : "已停用"}
                  </span>
                </div>
                <p className="mt-1 break-words text-[11.5px] text-muted">
                  {builtin_memory_enabled === null
                    ? "正在读取内置记忆库状态…"
                    : builtin_memory_enabled
                      ? "AI 可以在对话中记住新内容。自动召回只影响检索，不影响写入。"
                      : "内置记忆库已停用：AI 不会检索或写入记忆。自动召回仍按上面的开关独立运行。"}
                </p>
              </div>
              <Button
                size="sm"
                variant="secondary"
                className="max-md:min-h-11 max-md:w-full sm:shrink-0"
                onClick={() => navigate("/settings/mcp")}
              >
                管理 MCP
              </Button>
            </div>
          </div>
        </section>
          </>
        ) : null}

        {pending_cleanups.length > 0 ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-panel border border-accent/20 bg-accent-soft/50 p-3 text-[12.5px] text-accent-fg">
            <Info size={15} className="shrink-0" />
            <p className="min-w-0 flex-1">
              有 {pending_cleanups.length} 份原始依据待处理
            </p>
            <Button
              size="sm"
              variant="secondary"
              className="max-md:min-h-11"
              onClick={requestEvidenceCleanupRefresh}
            >
              处理
            </Button>
          </div>
        ) : null}

        <div className="min-w-0 shrink-0 rounded-panel border border-line bg-bg p-4 shadow-card">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <div className="relative w-full min-w-0 flex-1 basis-full sm:basis-auto">
              {/* 与侧栏「搜索会话」区分：加「记忆」前缀胶囊 + 画布底色 + Brain 图标。 */}
              <Brain
                size={14}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-accent"
              />
              <TextInput
                value={keyword}
                placeholder="搜索记忆内容或原始出处"
                aria-label="搜索记忆"
                className="border-accent/30 bg-canvas pl-8 text-[13px]"
                onChange={(event) => setKeyword(event.target.value)}
              />
            </div>
            <label className="flex min-w-0 max-w-full items-center gap-1.5 text-[12px] text-muted max-md:w-full">
              分类
              <select
                value={category_filter}
                aria-label="按分类筛选"
                className={cn(SELECT_CLASS, "max-md:flex-1")}
                onChange={(event) =>
                  setCategoryFilter(event.target.value as CategoryFilter)
                }
              >
                {CATEGORY_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex min-w-0 max-w-full items-center gap-1.5 text-[12px] text-muted max-md:w-full">
              来源
              <select
                value={source_filter}
                aria-label="按来源筛选"
                className={cn(SELECT_CLASS, "max-md:flex-1")}
                onChange={(event) => setSourceFilter(event.target.value as SourceFilter)}
              >
                {SOURCE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex min-w-0 max-w-full items-center gap-1.5 text-[12px] text-muted max-md:w-full">
              状态
              <select
                value={status_filter}
                aria-label="按状态筛选"
                className={cn(SELECT_CLASS, "max-md:flex-1")}
                onChange={(event) => setStatusFilter(event.target.value as StatusFilter)}
              >
                {STATUS_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex min-w-0 max-w-full items-center gap-1.5 text-[12px] text-muted max-md:w-full">
              时间段
              <select
                value={time_range}
                aria-label="按时间段筛选"
                className={cn(SELECT_CLASS, "max-md:flex-1")}
                onChange={(event) =>
                  setTimeRange(event.target.value as MemoryTimeRange)
                }
              >
                {TIME_RANGE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <Button
              size="sm"
              variant="ghost"
              className="max-md:min-h-11 max-md:w-full"
              disabled={!has_active_filter}
              onClick={resetFilters}
            >
              <RotateCcw size={14} />
              重置
            </Button>
            <span className="ml-auto min-w-0 text-[11.5px] text-muted max-md:ml-0 max-md:w-full">
              {is_list_loading
                ? "加载中…"
                : is_search_mode
                  ? list_total > records.length
                    ? `命中 ${list_total} 条，当前显示 ${records.length} 条`
                    : `命中 ${list_total} 条`
                  : `共 ${list_total} 条`}
            </span>
          </div>
          {is_fallback_search ? (
            <div className="mt-2 flex min-w-0 items-center gap-1.5 rounded-card border border-line bg-canvas px-2.5 py-1.5 text-[11.5px] text-muted">
              <Info size={13} className="shrink-0" />
              <span className="min-w-0 break-words">
                语义搜索不可用，已降级为关键词搜索
              </span>
            </div>
          ) : null}
        </div>

        <div className="grid min-w-0 gap-3 md:min-h-0 md:flex-1 md:grid-cols-[minmax(0,1fr)_320px] lg:grid-cols-[minmax(0,1fr)_360px]">
          <div className="min-h-0 min-w-0 overflow-hidden rounded-panel border border-line bg-bg shadow-card md:overflow-y-auto">
            {is_list_loading && records.length === 0 ? (
              <div className="flex min-h-40 items-center justify-center p-6 text-[12.5px] text-muted">
                加载中…
              </div>
            ) : list_error ? (
              <div className="flex min-h-40 flex-col items-center justify-center gap-2 p-6 text-center">
                <p className="max-w-sm break-words text-[12.5px] text-danger">
                  {list_error}
                </p>
                <Button size="sm" className="max-md:min-h-11" onClick={reloadList}>
                  重试
                </Button>
              </div>
            ) : records.length === 0 ? (
              is_search_mode ? (
                <EmptyState
                  icon={<Search size={22} />}
                  title="没有找到相关记忆"
                  description="换个说法再试，或改用分类、来源、时间等筛选条件。"
                  action={
                    has_active_filter ? (
                      <Button
                        size="sm"
                        className="max-md:min-h-11"
                        onClick={resetFilters}
                      >
                        重置筛选
                      </Button>
                    ) : undefined
                  }
                />
              ) : has_active_filter ? (
                <EmptyState
                  icon={<Brain size={22} />}
                  title="没有符合条件的记忆"
                  description="试试更换关键词，或重置全部筛选条件。"
                  action={
                    <Button
                      size="sm"
                      className="max-md:min-h-11"
                      onClick={resetFilters}
                    >
                      重置筛选
                    </Button>
                  }
                />
              ) : (
                <EmptyState
                  icon={<Brain size={22} />}
                  title="还没有记忆"
                  description="在对话里告诉 AI 你的偏好、计划或重要信息，它会自己判断要不要记住；也可以点右上角「新建记忆」手动添加。"
                />
              )
            ) : (
              <div className="flex min-w-0 flex-col divide-y divide-line/70">
                {records.map((record) => (
                  <button
                    key={record.id}
                    type="button"
                    onClick={() => selectMemory(record.id)}
                    className={cn(
                      "min-w-0 w-full p-3.5 text-left transition-colors hover:bg-canvas",
                      selected_id === record.id && breakpoint !== "narrow" && "bg-canvas",
                    )}
                  >
                    <div className="flex min-w-0 items-start justify-between gap-2">
                      <p
                        className={cn(
                          "line-clamp-2 min-w-0 flex-1 break-words text-[13px] leading-snug",
                          record.status === "active" ? "text-fg" : "text-muted",
                        )}
                      >
                        {record.content}
                      </p>
                      <span
                        className={cn("shrink-0", getStatusBadgeClass(record.status))}
                      >
                        {STATUS_LABELS[record.status]}
                      </span>
                    </div>
                    <div className="mt-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 break-words text-[11.5px] text-muted">
                      <span className="rounded-full bg-canvas px-2 text-[10.5px] leading-5">
                        {CATEGORY_LABELS[record.category]}
                      </span>
                      <span>{SOURCE_LABELS[record.source]}</span>
                      <span>{formatRelativeTime(record.updatedAt)}</span>
                      <span>原始依据 {record.evidence.length}</span>
                    </div>
                  </button>
                ))}
                {has_more ? (
                  <div className="flex justify-center p-3">
                    <Button
                      size="sm"
                      variant="secondary"
                      className="max-md:min-h-11"
                      disabled={is_loading_more}
                      onClick={() => void handleLoadMore()}
                    >
                      {is_loading_more ? "加载中…" : "加载更多"}
                    </Button>
                  </div>
                ) : null}
              </div>
            )}
          </div>

          {breakpoint !== "narrow" ? (
            <aside className="hidden min-h-0 min-w-0 md:block md:overflow-y-auto">
              {detail ? (
                <MemoryDetailPanel
                  detail={detail}
                  is_loading={is_detail_loading}
                  error={detail_error}
                  is_status_saving={is_status_saving}
                  on_retry={() => setDetailReloadToken((value) => value + 1)}
                  on_close={() => setSelectedId(null)}
                  on_edit={openEditDialog}
                  on_delete={setDeleteTarget}
                  on_toggle_status={(target) => void handleToggleStatus(target)}
                  on_preview_prompt={handlePreviewPrompt}
                  on_open_folder={(evidence) => void handleOpenEvidenceFolder(evidence)}
                />
              ) : is_detail_loading || detail_error ? (
                <MemoryDetailPanel
                  detail={null}
                  is_loading={is_detail_loading}
                  error={detail_error}
                  is_status_saving={false}
                  on_retry={() => setDetailReloadToken((value) => value + 1)}
                  on_close={() => setSelectedId(null)}
                  on_edit={openEditDialog}
                  on_delete={setDeleteTarget}
                  on_toggle_status={(target) => void handleToggleStatus(target)}
                  on_preview_prompt={handlePreviewPrompt}
                  on_open_folder={(evidence) => void handleOpenEvidenceFolder(evidence)}
                />
              ) : (
                <div className="flex h-full min-h-[200px] min-w-0 flex-col items-center justify-center gap-2 rounded-panel border border-line bg-bg p-4 text-center shadow-card">
                  <Brain size={20} className="text-muted" />
                  <p className="min-w-0 break-words text-[12.5px] text-muted">
                    从左侧选择一条记忆查看详情
                  </p>
                </div>
              )}
            </aside>
          ) : null}
        </div>
      </div>

      {breakpoint === "narrow" ? (
        <Dialog
          open={is_detail_open}
          onOpenChange={(open) => {
            if (!open) {
              setSelectedId(null);
            }
          }}
        >
          <DialogContent className="inset-0 h-full w-full min-w-0 max-w-none translate-x-0 translate-y-0 overflow-x-hidden overflow-y-auto rounded-none border-0 p-4">
            <DialogHeader title="记忆详情" />
            <MemoryDetailPanel
              detail={detail}
              is_loading={is_detail_loading}
              error={detail_error}
              is_status_saving={is_status_saving}
              on_retry={() => setDetailReloadToken((value) => value + 1)}
              on_edit={openEditDialog}
              on_delete={setDeleteTarget}
              on_toggle_status={(target) => void handleToggleStatus(target)}
              on_preview_prompt={handlePreviewPrompt}
              on_open_folder={(evidence) => void handleOpenEvidenceFolder(evidence)}
              show_header={false}
            />
          </DialogContent>
        </Dialog>
      ) : null}

      <Dialog
        open={editor_mode !== null}
        onOpenChange={(open) => {
          if (!open) {
            closeEditorDialog();
          }
        }}
      >
        <DialogContent>
          <DialogHeader
            title={editor_mode === "create" ? "新建记忆" : "编辑记忆"}
            description={
              editor_mode === "create"
                ? "手动创建的记忆不会保存原始依据（用户提示词）。"
                : "修改内容或分类后保存，变更历史会记录本次更新。"
            }
          />
          <DialogBody>
            {duplicate_notice ? (
              <div
                role="status"
                className="min-w-0 rounded-card border border-accent/30 bg-accent-soft/60 p-3"
              >
                <p className="text-[12.5px] font-medium text-accent-fg">
                  {duplicate_notice.restored
                    ? "相同内容原本已归档，已恢复为活跃"
                    : "已存在相同内容"}
                </p>
                <p className="mt-1 break-words text-[12px] leading-relaxed text-fg">
                  内容与既有记忆完全一致，本次<strong>没有新建记录</strong>。
                </p>
                <p className="mt-1 break-words text-[12px] leading-relaxed text-muted">
                  分类仍为「
                  {duplicate_notice.existingCategory
                    ? CATEGORY_LABELS[duplicate_notice.existingCategory]
                    : "未知"}
                  」，你选择的「{CATEGORY_LABELS[duplicate_notice.requestedCategory]}」
                  {duplicate_notice.existingCategory ===
                  duplicate_notice.requestedCategory
                    ? "与之相同。"
                    : "未生效——为避免覆盖已有归类，需要打开原记录后手动修改。"}
                </p>
                <div className="mt-2.5 flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="primary"
                    className="max-md:min-h-11"
                    onClick={openDuplicateRecord}
                  >
                    打开原记录
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="max-md:min-h-11"
                    onClick={closeEditorDialog}
                  >
                    取消
                  </Button>
                </div>
              </div>
            ) : null}
            <label className="flex flex-col gap-1.5">
              <span className="text-[12px] text-muted">内容</span>
              <TextArea
                value={editor_content}
                placeholder="例如：我每周三晚上打羽毛球"
                aria-label="记忆内容"
                disabled={is_saving || duplicate_notice !== null}
                onChange={(event) => {
                  // 按码点截断：浏览器 maxLength 按 UTF-16 码元计，emoji 会不一致。
                  const next = Array.from(event.target.value)
                    .slice(0, CONTENT_MAX_CHARS)
                    .join("");
                  setEditorContent(next);
                  if (next.length !== event.target.value.length) {
                    pushToast(
                      `已截断到 ${CONTENT_MAX_CHARS} 字符上限`,
                      "info",
                    );
                  }
                }}
              />
              <span
                className={cn(
                  "self-end text-[11px]",
                  countChars(editor_content) > CONTENT_MAX_CHARS
                    ? "text-danger"
                    : "text-muted",
                )}
              >
                {countChars(editor_content)}/{CONTENT_MAX_CHARS}
              </span>
            </label>
            <label className="flex items-center gap-2 text-[12px] text-muted">
              分类
              <select
                value={editor_category}
                aria-label="记忆分类"
                className={SELECT_CLASS}
                disabled={is_saving || duplicate_notice !== null}
                onChange={(event) =>
                  setEditorCategory(event.target.value as MemoryCategory)
                }
              >
                {CATEGORY_OPTIONS.filter((option) => option.value !== "all").map(
                  (option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ),
                )}
              </select>
            </label>
            {editor_error ? (
              <p className="break-words text-[12px] text-danger">{editor_error}</p>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button
              variant="secondary"
              className="max-md:min-h-11"
              disabled={is_saving}
              onClick={closeEditorDialog}
            >
              取消
            </Button>
            {/* 重复内容已经有独立的「打开原记录 / 取消」按钮，主保存按钮不再重复出现。 */}
            {duplicate_notice ? null : (
              <Button
                variant="primary"
                className="max-md:min-h-11"
                disabled={
                  is_saving ||
                  editor_content.trim().length === 0 ||
                  countChars(editor_content) > CONTENT_MAX_CHARS
                }
                onClick={() => void handleSaveEditor()}
              >
                {is_saving ? "保存中…" : "保存"}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={delete_target !== null}
        onOpenChange={(open) => {
          if (!open && !is_deleting) {
            setDeleteTarget(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader
            title="删除记忆"
            description={
              delete_target && delete_target.memory.evidence.length > 0
                ? "永久删除这条记忆。若没有其他记忆引用它的原始依据，会再询问是否删除原始依据。"
                : "永久删除这条记忆，无法恢复。"
            }
          />
          {delete_target ? (
            <div className="min-w-0 rounded-card bg-canvas p-3">
              <p className="line-clamp-3 break-words text-[12.5px] text-fg">
                {delete_target.memory.content}
              </p>
            </div>
          ) : null}
          <DialogFooter>
            <Button
              variant="secondary"
              className="max-md:min-h-11"
              disabled={is_deleting}
              onClick={() => setDeleteTarget(null)}
            >
              取消
            </Button>
            <Button
              variant="danger"
              className="max-md:min-h-11"
              disabled={is_deleting}
              onClick={() => void handleConfirmDelete()}
            >
              {is_deleting ? "删除中…" : "永久删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={prompt_preview !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPromptPreview(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader
            title="用户提示词全文"
            description={
              prompt_preview
                ? `原始依据 · ${formatDateTime(prompt_preview.createdAt)}`
                : undefined
            }
          />
          <pre className="min-w-0 max-w-full max-h-[60vh] overflow-y-auto whitespace-pre-wrap break-words rounded-card bg-canvas p-3 font-mono text-[11.5px] leading-relaxed text-fg">
            {prompt_preview?.text.trim() ? prompt_preview.text : "（提示词内容为空）"}
          </pre>
          <DialogFooter>
            <Button
              variant="secondary"
              className="max-md:min-h-11"
              onClick={() => setPromptPreview(null)}
            >
              关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function StatsStrip({ stats }: { stats: MemoryStats | null }) {
  const items: { label: string; value: string }[] = [
    { label: "总数", value: stats ? String(stats.total) : "—" },
    { label: "活跃", value: stats ? String(stats.active) : "—" },
    { label: "归档", value: stats ? String(stats.archived) : "—" },
    { label: "本周新增", value: stats ? String(stats.addedThisWeek) : "—" },
    {
      label: "最近更新",
      value: stats?.lastUpdatedAt ? formatRelativeTime(stats.lastUpdatedAt) : "暂无",
    },
  ];

  return (
    <div className="min-w-0 rounded-panel border border-line bg-bg p-3 shadow-card">
      <div className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3 lg:grid-cols-5">
        {items.map((item) => (
          <div key={item.label} className="min-w-0">
            <p className="text-[11px] text-muted">{item.label}</p>
            <p className="truncate text-[15px] font-medium tracking-[-0.01em] text-fg">
              {item.value}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}

interface MemoryDetailPanelProps {
  detail: MemoryDetail | null;
  is_loading: boolean;
  error: string | null;
  is_status_saving: boolean;
  on_retry: () => void;
  on_close?: () => void;
  on_edit: (memory: MemoryRecord) => void;
  on_delete: (detail: MemoryDetail) => void;
  on_toggle_status: (detail: MemoryDetail) => void;
  on_preview_prompt: (evidence: MemoryEvidenceDetail) => void;
  on_open_folder: (evidence: MemoryEvidenceDetail) => void;
  show_header?: boolean;
}

function MemoryDetailPanel({
  detail,
  is_loading,
  error,
  is_status_saving,
  on_retry,
  on_close,
  on_edit,
  on_delete,
  on_toggle_status,
  on_preview_prompt,
  on_open_folder,
  show_header = true,
}: MemoryDetailPanelProps) {
  if (is_loading) {
    return (
      <section className="min-w-0 rounded-panel border border-line bg-bg p-4 shadow-card">
        <p className="text-[12.5px] text-muted">加载中…</p>
      </section>
    );
  }

  if (error) {
    return (
      <section className="min-w-0 rounded-panel border border-line bg-bg p-4 shadow-card">
        <p className="break-words text-[12.5px] text-danger">{error}</p>
        <Button size="sm" className="mt-3 max-md:min-h-11" onClick={on_retry}>
          重试
        </Button>
      </section>
    );
  }

  if (!detail) {
    return (
      <section className="min-w-0 rounded-panel border border-line bg-bg p-4 shadow-card">
        <p className="text-[12.5px] text-muted">从左侧选择一条记忆查看详情</p>
      </section>
    );
  }

  const memory = detail.memory;
  const source_text = memory.sourceConversationTitle
    ? `${SOURCE_LABELS[memory.source]} · ${memory.sourceConversationTitle}`
    : SOURCE_LABELS[memory.source];
  const sorted_history = [...detail.history].sort(
    (left, right) => left.createdAt - right.createdAt,
  );

  return (
    <section className="min-w-0 overflow-hidden rounded-panel border border-line bg-bg shadow-card">
      {/* 操作栏置顶 sticky：详情栏首屏高度有限，关键操作必须不用滚动就能点到。 */}
      <div className="sticky top-0 z-10 flex min-w-0 flex-wrap items-center gap-1.5 border-b border-line/70 bg-bg/95 px-4 py-2 backdrop-blur">
        {show_header ? (
          <h2 className="min-w-0 flex-1 truncate text-[15px] font-medium tracking-[-0.01em] text-fg">
            记忆详情
          </h2>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        <Button
          size="sm"
          variant="secondary"
          className="max-md:min-h-11"
          onClick={() => on_edit(memory)}
        >
          <Pencil size={14} />
          编辑
        </Button>
        <Button
          size="sm"
          variant="secondary"
          className="max-md:min-h-11"
          disabled={is_status_saving}
          onClick={() => on_toggle_status(detail)}
        >
          <Archive size={14} />
          {memory.status === "active" ? "归档" : "恢复"}
        </Button>
        <Button
          size="sm"
          variant="danger"
          className="max-md:min-h-11"
          onClick={() => on_delete(detail)}
        >
          <Trash2 size={14} />
          删除
        </Button>
        {on_close ? (
          <IconButton label="关闭详情" size="sm" onClick={on_close}>
            <X size={15} />
          </IconButton>
        ) : null}
      </div>

      <div className="min-w-0 px-4 pb-4 pt-3">
      <p className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-fg">
        {memory.content}
      </p>

      <dl className="mt-3 divide-y divide-line/70 text-[12.5px]">
        <DetailRow label="分类" value={CATEGORY_LABELS[memory.category]} />
        <DetailRow label="来源" value={source_text} />
        <DetailRow label="创建时间" value={formatDateTime(memory.createdAt)} />
        <DetailRow label="更新时间" value={formatDateTime(memory.updatedAt)} />
        <div className="flex items-start justify-between gap-4 py-2">
          <dt className="shrink-0 text-muted">状态</dt>
          <dd>
            <span className={getStatusBadgeClass(memory.status)}>
              {STATUS_LABELS[memory.status]}
            </span>
          </dd>
        </div>
      </dl>

      <div className="mt-4">
        <h3 className="text-[12px] font-medium text-muted">变更历史</h3>
        {sorted_history.length === 0 ? (
          <p className="mt-1.5 text-[12px] text-muted">暂无变更记录。</p>
        ) : (
          <ol className="mt-2 flex flex-col gap-2">
            {sorted_history.map((entry) => (
              <li
                key={entry.id}
                className="rounded-card border border-line bg-canvas/60 p-2.5"
              >
                <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-muted">
                  <span
                    className={cn(
                      "rounded-full px-2 text-[10.5px] leading-5",
                      entry.event === "ADD" && "bg-accent-soft text-accent-fg",
                      entry.event === "UPDATE" && "bg-bg text-fg",
                      entry.event === "DELETE" && "bg-danger/10 text-danger",
                      entry.event === "ARCHIVE" && "bg-canvas text-muted",
                      entry.event === "RESTORE" && "bg-accent-soft text-accent-fg",
                    )}
                  >
                    {HISTORY_EVENT_LABELS[entry.event]}
                  </span>
                  <span>{formatDateTime(entry.createdAt)}</span>
                </div>
                {entry.event === "UPDATE" ? (
                  <div className="mt-1.5 flex flex-col gap-1 text-[12px] leading-relaxed">
                    <p className="break-words text-muted">
                      <span className="text-[10.5px]">旧值：</span>
                      {entry.oldContent ?? "（空）"}
                    </p>
                    <p className="break-words text-fg">
                      <span className="text-[10.5px] text-muted">→ 新值：</span>
                      {entry.newContent ?? "（空）"}
                    </p>
                  </div>
                ) : entry.event === "ARCHIVE" || entry.event === "RESTORE" ? (
                  <p className="mt-1.5 break-words text-[12px] leading-relaxed text-muted">
                    {entry.event === "ARCHIVE"
                      ? "已归档：不再参与自动召回，可由 AI 主动检索。"
                      : "已恢复为活跃：重新参与自动召回。"}
                  </p>
                ) : (
                  <p className="mt-1.5 break-words text-[12px] leading-relaxed text-fg">
                    {entry.event === "DELETE" ? entry.oldContent : entry.newContent}
                  </p>
                )}
              </li>
            ))}
          </ol>
        )}
      </div>

      <div className="mt-4">
        <h3 className="text-[12px] font-medium text-muted">原始依据</h3>
        {detail.evidence.length === 0 ? (
          <p className="mt-1.5 text-[12px] text-muted">
            {memory.source === "manual" ? "手动创建，无原始依据" : "本次未保存原始依据"}
          </p>
        ) : (
          <div className="mt-2 flex flex-col gap-2">
            {detail.evidence.map((evidence) => (
              <div
                key={evidence.evidenceId}
                className="rounded-card border border-line bg-canvas/60 p-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-fg">
                    {evidence.promptExcerpt}
                  </p>
                  <span className={cn("shrink-0", getStatusBadgeClass(evidence.status))}>
                    {STATUS_LABELS[evidence.status]}
                  </span>
                </div>
                {evidence.files.length > 0 ? (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {evidence.files.map((file_name, index) => (
                      <span
                        key={`${evidence.evidenceId}-${file_name}-${index}`}
                        className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-line bg-bg px-2.5 py-1 text-[11px] text-muted"
                      >
                        <FileText size={11} className="shrink-0" />
                        <span className="min-w-0 max-w-full break-all">
                          {file_name}
                        </span>
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="mt-1.5 text-[11.5px] text-muted">未引用附件</p>
                )}
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <span className="text-[11px] text-muted">
                    {formatDateTime(evidence.createdAt)}
                  </span>
                  <div className="ml-auto flex flex-wrap gap-1.5">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="max-md:min-h-11"
                      onClick={() => on_preview_prompt(evidence)}
                    >
                      查看提示词全文
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="max-md:min-h-11"
                      onClick={() => on_open_folder(evidence)}
                    >
                      <FolderOpen size={13} />
                      打开证据文件夹
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      </div>
    </section>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start justify-between gap-4 py-2">
      <dt className="shrink-0 text-muted">{label}</dt>
      <dd className="min-w-0 break-words text-right text-fg">{value}</dd>
    </div>
  );
}
